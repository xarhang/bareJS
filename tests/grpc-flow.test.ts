import { describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { BareJS } from '../src/core/bare';
import { bareAuth } from '../src/security/auth';
import {
  GrpcHealthStatus,
  GrpcStatus,
  createGrpcClient,
  createGrpcHealth,
  createGrpcServer,
  defineService,
  frameGrpcMessage,
  grpc,
  proto
} from '../src/grpc/index';

const describeGrpc = typeof (globalThis as any).Deno !== 'undefined' ? describe.skip : describe;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean, ms = 5000): Promise<boolean> => {
  for (const end = performance.now() + ms; performance.now() < end; await sleep(10)) if (done()) return true;
  return done();
};
const statusOf = (call: Promise<unknown>): Promise<unknown> => call.then(() => 'OK', (err) => err.status ?? err);

const Msg = proto.message({ data: proto.bytes(1), num: proto.int32(2) }, 'Msg');
const empty = new Uint8Array();

/** A server that answers with whatever `answer` does. */
async function rawServer(answer: (stream: http2.ServerHttp2Stream) => void) {
  const server = http2.createServer();
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (s) => { sessions.add(s); s.on('error', () => {}); });
  server.on('stream', (s) => { s.on('error', () => {}); answer(s); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop() { for (const s of sessions) s.destroy(); server.close(); }
  };
}

describeGrpc('gRPC gzip within the memory limits', () => {
  const big = 1024 * 1024;
  const packed = gzipSync(Msg.encode({ data: new Uint8Array(big - 64), num: 1 }));
  const frame = frameGrpcMessage(packed, true);

  it('keeps messages packed that it has no room for, and then delivers all of them in order', async () => {
    let unpacked = 0;
    let go!: () => void;
    const gate = new Promise<void>((resolve) => { go = resolve; });
    const svc = defineService('f.Up', {
      Up: {
        kind: 'client-stream', request: Msg, response: Msg,
        async handler(input) {
          await gate;
          let num = 0;
          for await (const m of input) { unpacked++; num = num * 2 + m.num; await sleep(1); }
          return { data: empty, num };
        }
      }
    });
    const server = createGrpcServer({ compression: 'gzip', maxMessageBytes: big, maxSessionMemory: 2 * big }).service(svc.name, svc.methods);
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const client = http2.connect(`http://127.0.0.1:${handle.port}`);
    const small = frameGrpcMessage(Msg.encode({ data: empty, num: 1 }));
    try {
      await new Promise<void>((resolve) => client.once('remoteSettings', () => resolve()));
      const before = process.memoryUsage();
      const replies = Array.from({ length: 60 }, () => new Promise<number>((resolve, reject) => {
        const req = client.request({
          ':method': 'POST', ':path': '/f.Up/Up', 'content-type': 'application/grpc', te: 'trailers', 'grpc-encoding': 'gzip'
        });
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('error', reject);
        req.on('end', () => {
          const all = Buffer.concat(chunks);
          resolve(all.length > 5 ? Msg.decode(all.subarray(5)).num : -1);
        });
        // All in one DATA frame, and more behind it
        req.write(Buffer.concat([small, ...Array(8).fill(frame), small]));
        req.end(Buffer.concat([frame, small]));
      }));
      await sleep(500);
      const after = process.memoryUsage();
      const used = after.arrayBuffers + after.external - before.arrayBuffers - before.external;
      // 60 streams with 9 MB each: 540 MB when all of it is unpacked
      expect(used).toBeLessThan(100 * big);
      expect(unpacked).toBe(0);
      go();
      expect(new Set(await Promise.all(replies))).toEqual(new Set([2 ** 12 - 1]));
      expect(unpacked).toBe(60 * 12);
    } finally {
      go();
      client.destroy();
      await handle.stop(0);
    }
  }, 30_000);

  it('goes on with small messages while another stream holds all the room', async () => {
    let hold!: () => void;
    const held = new Promise<void>((resolve) => { hold = resolve; });
    const svc = defineService('f.Mix', {
      Hold: { kind: 'client-stream', request: Msg, response: Msg, async handler(input) { await held; for await (const _ of input); return { data: empty, num: 0 }; } },
      Echo: { kind: 'bidi-stream', request: Msg, response: Msg, async *handler(input) { for await (const m of input) yield m; } }
    });
    const server = createGrpcServer({ compression: 'gzip', maxMessageBytes: big, maxSessionMemory: big / 2 }).service(svc.name, svc.methods);
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const client = createGrpcClient(`http://127.0.0.1:${handle.port}`, svc, { compression: 'gzip' });
    try {
      const holding = client.Hold(Array.from({ length: 4 }, () => ({ data: new Uint8Array(big - 64), num: 1 })));
      await sleep(200);
      const got: number[] = [];
      for await (const m of client.Echo(Array.from({ length: 100 }, (_, num) => ({ data: new Uint8Array(1000), num })), { timeoutMs: 5000 })) got.push(m.num);
      expect(got).toEqual(Array.from({ length: 100 }, (_, i) => i));
      hold();
      expect((await holding).num).toBe(0);
    } finally {
      hold();
      await client.close(0);
      await handle.stop(0);
    }
  }, 15_000);
});

describeGrpc('createGrpcClient() streams', () => {
  let sent = 0;
  let left = 0;
  const svc = defineService('f.Down', {
    Down: {
      kind: 'server-stream', request: Msg, response: Msg,
      async *handler(req) {
        try {
          for (let num = 0; num < req.num; num++) { sent++; yield { data: new Uint8Array(32_768), num }; }
        } finally { left++; }
      }
    },
    Large: { request: Msg, response: Msg, handler: () => ({ data: new Uint8Array(1_000_000), num: 1 }) },
    Hang: { request: Msg, response: Msg, handler: () => new Promise<never>(() => {}) }
  });
  const start = async (options: { compression?: 'gzip' } = {}) => {
    sent = left = 0;
    const handle = await createGrpcServer(options).service(svc.name, svc.methods).listen(0, { host: '127.0.0.1' });
    return { handle, client: createGrpcClient(`http://127.0.0.1:${handle.port}`, svc, options) };
  };

  it('ends the call when the app leaves the loop', async () => {
    const { handle, client } = await start();
    try {
      for await (const m of client.Down({ data: empty, num: 1_000_000 })) if (m.num === 1) break;
      expect(await until(() => left === 1)).toBe(true);
      expect(sent).toBeLessThan(1000);
    } finally {
      await client.close(0);
      await handle.stop(0);
    }
  });

  for (const options of [{}, { compression: 'gzip' as const }]) {
    it(`slows the server down to the app, and loses nothing (${options.compression ?? 'no compression'})`, async () => {
      const { handle, client } = await start(options);
      try {
        const total = options.compression ? 20_000 : 400;
        const it = client.Down({ data: empty, num: total })[Symbol.asyncIterator]();
        expect((await it.next()).value.num).toBe(0);
        await sleep(500);
        const early = sent;
        await sleep(300);
        expect(sent).toBe(early);
        expect(sent).toBeLessThan(total);
        // Other calls on the connection do not wait for this one
        expect((await client.Large({ data: empty, num: 0 }, { timeoutMs: 5000 })).data.length).toBe(1_000_000);
        let next = 1;
        for (let r = await it.next(); !r.done; r = await it.next()) {
          if (r.value.num !== next++) throw new Error(`message ${r.value.num} instead of ${next - 1}`);
          if (next === 50) await sleep(50);
        }
        expect(next).toBe(total);
      } finally {
        await client.close(0);
        await handle.stop(0);
      }
    }, 30_000);
  }

  it('gives a short stream to an app that starts to read late', async () => {
    const { handle, client } = await start();
    try {
      const stream = client.Down({ data: empty, num: 20 });
      await sleep(300);
      let n = 0;
      for await (const _ of stream) n++;
      expect(n).toBe(20);
    } finally {
      await client.close(0);
      await handle.stop(0);
    }
  });

  it('refuses an address of another protocol, and takes one without', async () => {
    for (const target of ['ftp://127.0.0.1:1', 'dns:///127.0.0.1:1', 'unix:///tmp/x']) expect(() => createGrpcClient(target, svc)).toThrow(/Unsupported client protocol/);
    const { handle, client } = await start();
    const plain = createGrpcClient(`127.0.0.1:${handle.port}`, svc);
    try {
      expect((await plain.Large({ data: empty, num: 0 })).num).toBe(1);
    } finally {
      await plain.close(0);
      await client.close(0);
      await handle.stop(0);
    }
  });

  it('close() waits for open calls only for the given time', async () => {
    const { handle, client } = await start();
    try {
      const hanging = statusOf(client.Hang({ data: empty, num: 0 }));
      await sleep(50);
      const t = performance.now();
      await client.close(200);
      expect(performance.now() - t).toBeLessThan(3000);
      expect(await hanging).toBe(GrpcStatus.CANCELLED);
      expect(await statusOf(client.Large({ data: empty, num: 0 }))).toBe(GrpcStatus.CANCELLED);
    } finally {
      await handle.stop(0);
    }
  });

  it('a time limit that is over at once is DEADLINE_EXCEEDED', async () => {
    const { handle, client } = await start();
    try {
      for (let i = 0; i < 20; i++) {
        expect(await statusOf(client.Hang({ data: empty, num: 0 }, { timeoutMs: 1e-6 }))).toBe(GrpcStatus.DEADLINE_EXCEEDED);
      }
    } finally {
      await client.close(0);
      await handle.stop(0);
    }
  });

  it('reports a cut-off message, a lost connection and the error page of a proxy', async () => {
    const read = async (url: string) => {
      const client = createGrpcClient(url, svc);
      try {
        return await statusOf((async () => { for await (const _ of client.Down({ data: empty, num: 1 })); })());
      } finally {
        await client.close(0);
      }
    };
    const headers = { ':status': 200, 'content-type': 'application/grpc' };
    const cut = await rawServer((s) => {
      s.respond(headers, { waitForTrailers: true });
      s.on('wantTrailers', () => s.sendTrailers({ 'grpc-status': '0' }));
      s.end(Buffer.from([0, 0, 0, 0, 9, 1]));
    });
    const lost = await rawServer((s) => { s.respond(headers); setTimeout(() => s.session?.destroy(), 50); });
    const page = await rawServer((s) => { s.respond({ ':status': 503, 'content-type': 'text/html' }); s.end('<h1>down</h1>'); });
    try {
      expect(await read(cut.url)).toBe(GrpcStatus.INTERNAL);
      expect(await read(lost.url)).toBe(GrpcStatus.UNAVAILABLE);
      expect(await read(page.url)).toBe(GrpcStatus.UNAVAILABLE);
    } finally {
      cut.stop();
      lost.stop();
      page.stop();
    }
  });
});

describeGrpc('gRPC health over the life of a server', () => {
  const health = createGrpcHealth();
  const check = async (port: number, service: string) => {
    const client = createGrpcClient(`http://127.0.0.1:${port}`, health);
    try {
      return ((await client.Check!({ service })) as any).status;
    } finally {
      await client.close(0);
    }
  };
  const Api = { Get: { request: Msg, response: Msg, handler: (r: any) => r } };

  it('serves again after a stop and a new start, and while one of two listeners is left', async () => {
    const server = createGrpcServer({ health: true }).service('f.Api', Api);
    const first = await server.listen(0, { host: '127.0.0.1' });
    await first.stop(0);
    const second = await server.listen(0, { host: '127.0.0.1' });
    const third = await server.listen(0, { host: '127.0.0.1' });
    try {
      expect(await check(second.port, 'f.Api')).toBe(GrpcHealthStatus.SERVING);
      await third.stop(0);
      expect(await check(second.port, 'f.Api')).toBe(GrpcHealthStatus.SERVING);
    } finally {
      await second.stop(0);
      await third.stop(0);
    }
  });

  it('resume() brings back what was set before shutdown()', () => {
    const h = createGrpcHealth({ services: { up: 1, down: 2, gone: 1 } });
    h.resume();
    h.shutdown();
    h.shutdown();
    h.clearStatus('gone');
    expect(h.getStatus('up')).toBe(GrpcHealthStatus.NOT_SERVING);
    h.resume();
    expect([h.getStatus(''), h.getStatus('up'), h.getStatus('down'), h.getStatus('gone')]).toEqual([1, 1, 2, undefined]);
  });

  it('a service that was cleared stays unknown through shutdown() and resume()', () => {
    const h = createGrpcHealth({ services: { up: 1 } });
    h.clearStatus('');
    h.shutdown();
    expect([h.getStatus(''), h.getStatus('up')]).toEqual([undefined, GrpcHealthStatus.NOT_SERVING]);
    h.resume();
    expect([h.getStatus(''), h.getStatus('up')]).toEqual([undefined, GrpcHealthStatus.SERVING]);
  });

  it('Watch sends a change that comes during its first reply', async () => {
    const h = createGrpcHealth();
    const ac = new AbortController();
    const watch = (h.methods.Watch!.handler as any)({ service: '' }, { signal: ac.signal }) as AsyncGenerator<{ status: number }>;
    expect((await watch.next()).value.status).toBe(1);
    h.setStatus('', GrpcHealthStatus.NOT_SERVING);
    expect((await watch.next()).value.status).toBe(2);
    ac.abort();
    expect((await watch.next()).done).toBe(true);
  });

  it('the documented order lets a probe without a token in, and nobody else', async () => {
    const auth = bareAuth({ secret: 'probe-secret-0123456789-0123456789-ab' });
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [defineService('f.Api', Api)], health: true });
    const app = new BareJS()
      .use((ctx: any, next: any) => (new URL(ctx.req.url).pathname.startsWith('/grpc.health.v1.Health/') ? next() : auth(ctx, next)))
      .use(plugin);
    await app.listen(0, '127.0.0.1');
    const client = createGrpcClient(`http://127.0.0.1:${plugin.port}`, { name: 'f.Api', methods: Api });
    try {
      expect(await check(plugin.port!, '')).toBe(GrpcHealthStatus.SERVING);
      expect(await statusOf(client.Get({ data: empty, num: 1 }))).toBe(GrpcStatus.UNAUTHENTICATED);
    } finally {
      await client.close(0);
      await app.stop(true);
    }
  });
});
