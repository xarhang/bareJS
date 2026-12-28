import { connect } from 'node:http2';
import { checksOf, eq, failsWith, is, ok } from './lib.ts';

const check = checksOf('grpc');

check(
  {
    name: 'proto round-trip, framing, timeout helpers and toProto',
    kind: 'basic',
    covers: [
      'GrpcStatus',
      'GrpcError',
      'GrpcError.status',
      'GrpcError.details',
      'GrpcError.metadata',
      'DEFAULT_MAX_MESSAGE_BYTES',
      'DEFAULT_MAX_PROTO_DEPTH',
      'assertGrpcRuntime',
      'httpStatusToGrpcStatus',
      'defineService',
      'proto',
      'proto.{int32,int64,uint32,uint64,sint32,sint64,fixed32,fixed64,sfixed32,sfixed64,float,double,bool,string,bytes,enum,nested,optional,repeated,map,message}()',
      'ProtoDecodeOptions.maxDepth',
      'toProto',
      'frameGrpcMessage',
      'createGrpcFrameDecoder',
      'createGrpcFrameDecoder().{push,hasIncomplete,reset}()',
      'parseGrpcTimeout',
      'formatGrpcTimeout',
      'encodeGrpcMessage',
      'decodeGrpcMessage'
    ]
  },
  ({ lib }) => {
    const {
      GrpcStatus,
      GrpcError,
      DEFAULT_MAX_MESSAGE_BYTES,
      DEFAULT_MAX_PROTO_DEPTH,
      assertGrpcRuntime,
      httpStatusToGrpcStatus,
      defineService,
      proto,
      toProto,
      frameGrpcMessage,
      createGrpcFrameDecoder,
      parseGrpcTimeout,
      formatGrpcTimeout,
      encodeGrpcMessage,
      decodeGrpcMessage
    } = lib;
    assertGrpcRuntime();
    is(httpStatusToGrpcStatus(401), GrpcStatus.UNAUTHENTICATED);
    is(httpStatusToGrpcStatus(403), GrpcStatus.PERMISSION_DENIED);
    is(httpStatusToGrpcStatus(429), GrpcStatus.RESOURCE_EXHAUSTED);
    is(GrpcStatus.OK, 0);
    ok(DEFAULT_MAX_MESSAGE_BYTES > 0);
    ok(DEFAULT_MAX_PROTO_DEPTH > 0);
    const err = new GrpcError(GrpcStatus.NOT_FOUND, 'missing item', { 'x-err': '1' });
    is(err.status, 5);
    is(err.details, 'missing item');
    eq(err.metadata, { 'x-err': '1' });
    const Inner = proto.message({ x: proto.int32(1) }, 'Inner');
    const Req = proto.message({
      i32: proto.int32(1),
      i64: proto.int64(2),
      u32: proto.uint32(3),
      u64: proto.uint64(4),
      s32: proto.sint32(5),
      s64: proto.sint64(6),
      f32: proto.fixed32(7),
      f64: proto.fixed64(8),
      sf32: proto.sfixed32(9),
      sf64: proto.sfixed64(10),
      flt: proto.float(11),
      dbl: proto.double(12),
      flag: proto.bool(13),
      str: proto.string(14),
      bin: proto.bytes(15),
      en: proto.enum(16, { A: 0, B: 1 }),
      sub: proto.nested(17, Inner),
      opt: proto.optional(proto.int32(18)),
      rep: proto.repeated(proto.int32(19)),
      mp: proto.map(20, proto.string(1), proto.int32(2))
    }, 'Req');
    const sample = {
      i32: -3, i64: -4n, u32: 4_000_000_000, u64: 9n, s32: -5, s64: -6n,
      f32: 7, f64: 8n, sf32: -9, sf64: -10n, flt: 1.5, dbl: 2.5, flag: true,
      str: 'hi', bin: new Uint8Array([1, 2]), en: 1, sub: { x: 3 }, opt: 0,
      rep: [1, 2], mp: { a: 1 }
    };
    const encoded = Req.encode(sample);
    const decoded = Req.decode(encoded, { maxDepth: 8 });
    is(decoded.u32, 4_000_000_000);
    is(decoded.str, 'hi');
    const frames: Uint8Array[] = [];
    const dec = createGrpcFrameDecoder(1024, (p: Uint8Array) => frames.push(p));
    dec.push(frameGrpcMessage(encoded));
    is(dec.hasIncomplete(), false);
    dec.reset();
    is(frames.length, 1);
    is(parseGrpcTimeout(formatGrpcTimeout(250)), 250);
    is(decodeGrpcMessage(encodeGrpcMessage('hello world')), 'hello world');
    const svc = defineService('test.Svc', { Call: { request: Req, response: Req, handler: (x: any) => x } });
    const idl = toProto([svc], 'test');
    ok(idl.includes('service Svc'));
  }
);

check(
  {
    name: 'grpc() plugin and createGrpcServer() lifecycle with all options',
    kind: 'basic',
    covers: [
      'grpc',
      'grpc.{port,services,host,reusePort,tls,maxMessageBytes,maxDepth,maxConcurrentStreams,maxSessionMemory,maxHeaderListPairs,maxHeaderListBytes,maxRstPerSecond,defaultTimeoutMs,drainTimeoutMs,interceptors}',
      'grpc.tls.{key,cert,ca}',
      'grpc().toProto()',
      'createGrpcServer',
      'createGrpcServer.{maxMessageBytes,maxDepth,maxConcurrentStreams,maxSessionMemory,maxHeaderListPairs,maxHeaderListBytes,maxRstPerSecond,defaultTimeoutMs,drainTimeoutMs,authorize,shutdownSignal}',
      'createGrpcServer().{use,service,toProto,listen,stop}()',
      'createGrpcServer().listen.{host,reusePort,tls}',
      'createGrpcServer().listen.tls.{key,cert,ca}'
    ]
  },
  async ({ lib, cleanup }) => {
    const { grpc, defineService, createGrpcServer, proto } = lib;
    const Msg = proto.message({ n: proto.int32(1) }, 'Msg');
    const svcMethods = {
      Echo: { request: Msg, response: Msg, handler: ({ n }: { n: number }) => ({ n }) },
      Stream: { kind: 'server-stream' as const, request: Msg, response: Msg, handler: async function* ({ n }: { n: number }) { yield { n }; } },
      CS: { kind: 'client-stream' as const, request: Msg, response: Msg, handler: async (s: AsyncIterable<{ n: number }>) => { let sum = 0; for await (const m of s) sum += m.n; return { n: sum }; } },
      Bidi: { kind: 'bidi-stream' as const, request: Msg, response: Msg, handler: async function* (s: AsyncIterable<{ n: number }>) { for await (const m of s) yield m; } }
    };
    const svc = defineService('test.Echo', svcMethods);
    const plugin = grpc({
      port: 0,
      host: '127.0.0.1',
      reusePort: false,
      services: [svc],
      maxMessageBytes: 1024 * 1024,
      maxDepth: 16,
      maxConcurrentStreams: 100,
      maxSessionMemory: 10 * 1024 * 1024,
      maxHeaderListPairs: 128,
      maxHeaderListBytes: 16384,
      maxRstPerSecond: 100,
      defaultTimeoutMs: 5000,
      drainTimeoutMs: 1000,
      interceptors: [async (_ctx: any, next: () => Promise<void>) => next()]
    });
    ok(plugin.toProto('test').includes('service Echo'));

    const server = createGrpcServer({
      maxMessageBytes: 1024 * 1024,
      maxDepth: 16,
      maxConcurrentStreams: 100,
      maxSessionMemory: 10 * 1024 * 1024,
      maxHeaderListPairs: 128,
      maxHeaderListBytes: 16384,
      maxRstPerSecond: 100,
      defaultTimeoutMs: 5000,
      drainTimeoutMs: 1000,
      authorize: () => ({ ok: true }),
      shutdownSignal: () => undefined
    });
    server.use(async (_ctx: any, next: () => Promise<void>) => next());
    server.service('test.Echo', svcMethods);
    ok(server.toProto('test').includes('service Echo'));
    const listening = await server.listen(0, { host: '127.0.0.1', reusePort: false });
    cleanup(() => listening.stop(50));
    ok(listening.port > 0);
    await server.stop(50);
  }
);

check({ name: 'samePort answers gRPC and HTTP/1.1 on the port of the app', kind: 'basic', covers: ['grpc.samePort'] }, async (t) => {
  const { grpc, defineService, frameGrpcMessage, proto } = t.lib;
  const Msg = proto.message({ n: proto.int32(1) }, 'Msg');
  const svc = defineService('test.Same', { Add: { request: Msg, response: Msg, handler: ({ n }: { n: number }) => ({ n: n + 1 }) } });
  const app = new t.App();
  app.get('/web', () => ({ web: true }));
  app.use(grpc({ samePort: true, services: [svc] }));
  const server = await app.listen(0, '127.0.0.1');
  t.cleanup(() => app.stop(true));
  const origin = `http://127.0.0.1:${server.port}`;
  eq(await (await fetch(`${origin}/web`)).json(), { web: true });

  const client = connect(origin);
  t.cleanup(() => client.destroy());
  const reply = await new Promise<{ body: Buffer; status: unknown }>((resolve, reject) => {
    const parts: Buffer[] = [];
    let status: unknown;
    client.on('error', reject);
    const call = client.request({ ':method': 'POST', ':path': '/test.Same/Add', 'content-type': 'application/grpc', te: 'trailers' });
    call.on('trailers', (h) => { status = h['grpc-status']; });
    call.on('data', (part: Buffer) => parts.push(part));
    call.on('end', () => resolve({ body: Buffer.concat(parts), status }));
    call.on('error', reject);
    call.end(frameGrpcMessage(Msg.encode({ n: 41 })));
  });
  is(reply.status, '0');
  is(Msg.decode(reply.body.subarray(5)).n, 42);
});

check({ name: 'samePort refuses a port, host or tls of its own', kind: 'wrong-input', covers: ['grpc.samePort'] }, async ({ lib }) => {
  for (const own of [{ port: 1 }, { host: '127.0.0.1' }, { tls: {} }]) {
    await failsWith(() => lib.grpc({ samePort: true, services: [], ...own }), /cannot be set together with `samePort`/);
  }
});

check(
  {
    name: 'rejects invalid options and oversized frames',
    kind: 'wrong-input',
    covers: ['createGrpcServer', 'createGrpcFrameDecoder', 'assertGrpcRuntime']
  },
  async ({ lib }) => {
    await failsWith(() => lib.createGrpcServer({ maxMessageBytes: NaN }), /positive integer/);
    await failsWith(() => lib.assertGrpcRuntime('1.2.14', '22.0.0'), /Bun 1\.5\.0/);
    await failsWith(() => lib.createGrpcFrameDecoder(4, () => {}).push(new Uint8Array([0, 0, 0, 0, 99])), /exceeds limit/);
  }
);
