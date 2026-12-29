const entry = typeof globalThis.Bun !== 'undefined' ? '../../dist/index.js' : '../../dist/node.js';
const { BareJS, bareAuth, createToken, csrf, rateLimit } = await import(entry);
import { defineService, grpc, proto, GrpcError, GrpcStatus } from '../../dist/grpc.js';

const SECRET = process.env.GRPC_TEST_SECRET || 'interop-secret-0123456789abcdef';
const USE_TLS = process.env.GRPC_TLS === '1';
const USE_REUSE = process.env.GRPC_REUSE === '1';
const GRPC_PORT = Number(process.env.GRPC_PORT || 0);
const HTTP_PORT = Number(process.env.HTTP_PORT || 0);
const TEST_KEY = process.env.GRPC_TLS_KEY || '';
const TEST_CERT = process.env.GRPC_TLS_CERT || '';

const SumRequest = proto.message({ a: proto.int32(1), b: proto.int32(2) }, 'SumRequest');
const SumReply = proto.message({ result: proto.int32(1), user: proto.string(2), pid: proto.int32(3) }, 'SumReply');
const ChunkMsg = proto.message({ data: proto.bytes(1), seq: proto.int32(2) }, 'ChunkMsg');
const StreamReq = proto.message({ count: proto.int32(1), size: proto.int32(2) }, 'StreamReq');

let handlerCalls = 0;
let deadlineAborts = 0;
let cancelAborts = 0;
let authOkCalls = 0;
let forbiddenCalls = 0;
let limitedCalls = 0;

const mainSvc = defineService('interop.Test', {
  Add: {
    request: SumRequest,
    response: SumReply,
    handler(req, ctx) {
      handlerCalls++;
      return { result: req.a + req.b, user: String(ctx.user?.sub ?? ''), pid: process.pid };
    }
  },
  ServerStream: {
    kind: 'server-stream',
    request: SumRequest,
    response: SumReply,
    async *handler(req) {
      for (let i = 0; i < req.a; i++) {
        yield { result: req.b + i, user: '', pid: process.pid };
      }
    }
  },
  ClientStream: {
    kind: 'client-stream',
    request: SumRequest,
    response: SumReply,
    async handler(input) {
      let sum = 0;
      for await (const msg of input) sum += msg.a + msg.b;
      return { result: sum, user: '', pid: process.pid };
    }
  },
  BidiStream: {
    kind: 'bidi-stream',
    request: SumRequest,
    response: SumReply,
    async *handler(input) {
      for await (const msg of input) {
        yield { result: msg.a * msg.b, user: '', pid: process.pid };
      }
    }
  },
  SlowWait: {
    request: SumRequest,
    response: SumReply,
    async handler(req, ctx) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 10_000);
        ctx.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            if (req.a === 1) deadlineAborts++;
            if (req.a === 2) cancelAborts++;
            resolve();
          },
          { once: true }
        );
      });
      return { result: 0, user: '', pid: process.pid };
    }
  },
  Backpressure: {
    kind: 'server-stream',
    request: StreamReq,
    response: ChunkMsg,
    async *handler(req) {
      const payload = new Uint8Array(Math.max(1, req.size)).fill(0x5a);
      for (let i = 0; i < req.count; i++) {
        yield { data: payload, seq: i };
      }
    }
  },
  SecretFail: {
    request: SumRequest,
    response: SumReply,
    handler() {
      throw new Error('SUPER_SECRET_PASSWORD_12345');
    }
  },
  CustomError: {
    request: SumRequest,
    response: SumReply,
    handler() {
      throw new GrpcError(GrpcStatus.FAILED_PRECONDITION, 'custom-reason');
    }
  }
});

const authSvc = defineService('interop.Auth', {
  WhoAmI: {
    request: SumRequest,
    response: SumReply,
    handler(req, ctx) {
      authOkCalls++;
      return { result: req.a + req.b, user: String(ctx.user?.sub ?? ''), pid: process.pid };
    }
  },
  Forbidden: {
    request: SumRequest,
    response: SumReply,
    handler() {
      forbiddenCalls++;
      return { result: 0, user: '', pid: process.pid };
    }
  },
  Limited: {
    request: SumRequest,
    response: SumReply,
    handler() {
      limitedCalls++;
      return { result: 1, user: '', pid: process.pid };
    }
  }
});

const app = new BareJS();
app.use(csrf());
app.use((ctx, next) => {
  const path = new URL(ctx.req.url).pathname;
  if (path === '/interop.Auth/Forbidden') {
    return new Response(JSON.stringify({ message: 'forbidden' }), {
      status: 403,
      headers: { 'content-type': 'application/json' }
    });
  }
  return next();
});
const authGuard = bareAuth(SECRET);
const limitGuard = rateLimit({ max: 1, windowMs: 60_000, keyGenerator: (ctx) => new URL(ctx.req.url).pathname });
app.use((ctx, next) => {
  const path = new URL(ctx.req.url).pathname;
  if (path.startsWith('/interop.Auth/')) {
    return authGuard(ctx, () => {
      if (path === '/interop.Auth/Limited') return limitGuard(ctx, next);
      return next();
    });
  }
  return next();
});

const SAME_PORT = process.env.GRPC_SAME_PORT === '1';
const tls = USE_TLS ? { tls: { key: TEST_KEY, cert: TEST_CERT } } : {};
const plugin = grpc({
  services: [mainSvc, authSvc],
  health: true,
  reflection: true,
  ...(SAME_PORT ? { samePort: true } : { port: GRPC_PORT, host: '127.0.0.1', reusePort: USE_REUSE, ...tls })
});
app.use(plugin);

app.get('/stats', () => ({
  handlerCalls,
  deadlineAborts,
  cancelAborts,
  authOkCalls,
  forbiddenCalls,
  limitedCalls,
  heapUsed: process.memoryUsage().heapUsed,
  rss: process.memoryUsage().rss,
  pid: process.pid
}));

app.get('/token', async () => ({
  token: await createToken({ sub: 'go-client' }, SECRET)
}));

app.post('/csrf-check', () => ({ ok: true }));

const httpHandle = app.listen(HTTP_PORT, '127.0.0.1', USE_REUSE, SAME_PORT ? tls : {});

async function waitReady() {
  for (let i = 0; i < 400; i++) {
    const addr = typeof httpHandle?.address === 'function' ? httpHandle.address() : httpHandle?.address;
    const httpPort = Number(httpHandle?.port ?? addr?.port ?? app?.server?.port ?? app?.server?.raw?.port ?? 0);
    if (plugin.port && plugin.port > 0 && httpPort > 0) {
      console.log(JSON.stringify({ ready: true, httpPort, grpcPort: plugin.port, pid: process.pid }));
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  process.exit(1);
}
waitReady();

process.on('SIGTERM', async () => {
  await app.stop(true);
  process.exit(0);
});
