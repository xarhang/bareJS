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
      proto,
      toProto,
      frameGrpcMessage,
      createGrpcFrameDecoder,
      parseGrpcTimeout,
      formatGrpcTimeout,
      encodeGrpcMessage,
      decodeGrpcMessage
    } = lib;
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
    const idl = toProto({ 'test.Svc': { Call: { request: Req, response: Req } } }, 'test');
    ok(idl.includes('service Svc'));
  }
);

check(
  {
    name: 'createGrpcServer and createGrpcClient unary round-trip with all options',
    kind: 'basic',
    covers: [
      'createGrpcServer',
      'createGrpcServer.{maxMessageBytes,maxDepth,maxConcurrentStreams,defaultTimeoutMs}',
      'createGrpcServer().{use,service,toProto,listen,stop}()',
      'createGrpcServer().listen.{host,reusePort,tls}',
      'createGrpcServer().listen.tls.{key,cert,ca}',
      'createGrpcClient',
      'createGrpcClient.{timeoutMs,metadata,maxMessageBytes,maxDepth,tls,services}',
      'createGrpcClient.tls.{ca,cert,key,servername,rejectUnauthorized}',
      'createGrpcClient().{unary,serverStream,clientStream,bidiStream,close}()',
      'createGrpcClient().services',
      'createGrpcClient().unary.{metadata,timeoutMs,signal}',
      'createGrpcClient().serverStream.{metadata,timeoutMs,signal}',
      'createGrpcClient().clientStream.{metadata,timeoutMs,signal}',
      'createGrpcClient().bidiStream.{metadata,timeoutMs,signal}'
    ]
  },
  async ({ lib, cleanup }) => {
    const { createGrpcServer, createGrpcClient, proto } = lib;
    const Msg = proto.message({ n: proto.int32(1) }, 'Msg');
    const svc = {
      Echo: { request: Msg, response: Msg, handler: ({ n }: { n: number }) => ({ n }) },
      Stream: { kind: 'server-stream' as const, request: Msg, response: Msg, handler: async function* ({ n }: { n: number }) { yield { n }; } },
      CS: { kind: 'client-stream' as const, request: Msg, response: Msg, handler: async (s: AsyncIterable<{ n: number }>) => { let sum = 0; for await (const m of s) sum += m.n; return { n: sum }; } },
      Bidi: { kind: 'bidi-stream' as const, request: Msg, response: Msg, handler: async function* (s: AsyncIterable<{ n: number }>) { for await (const m of s) yield m; } }
    };
    const server = createGrpcServer({
      maxMessageBytes: 1024 * 1024,
      maxDepth: 16,
      maxConcurrentStreams: 100,
      defaultTimeoutMs: 5000
    });
    server.use(async (_ctx: any, next: () => Promise<void>) => next());
    server.service('test.Echo', svc);
    ok(server.toProto('test').includes('service Echo'));
    const listening = await server.listen(0, { host: '127.0.0.1', reusePort: false });
    cleanup(() => listening.stop());
    const client = createGrpcClient(`http://127.0.0.1:${listening.port}`, {
      timeoutMs: 3000,
      metadata: { 'x-test': '1' },
      maxMessageBytes: 1024 * 1024,
      maxDepth: 16,
      tls: { rejectUnauthorized: true, servername: 'localhost' },
      services: { 'test.Echo': svc }
    });
    cleanup(() => client.close());
    const callOpts = { metadata: { 'x-c': '1' }, timeoutMs: 2000, signal: new AbortController().signal };
    eq(await client.unary('/test.Echo/Echo', Msg, Msg, { n: 42 }, callOpts), { n: 42 });
    ok(client.services['test.Echo']);
    const ss: number[] = [];
    for await (const m of client.serverStream('/test.Echo/Stream', Msg, Msg, { n: 7 }, callOpts)) ss.push(m.n);
    eq(ss, [7]);
    const cs = client.clientStream('/test.Echo/CS', Msg, Msg, callOpts);
    cs.send({ n: 3 });
    eq(await cs.end(), { n: 3 });
    const bidi = client.bidiStream('/test.Echo/Bidi', Msg, Msg, callOpts);
    bidi.send({ n: 9 });
    bidi.end();
    const bs: number[] = [];
    for await (const m of bidi) bs.push(m.n);
    eq(bs, [9]);
    await server.stop();
  }
);

check(
  {
    name: 'rejects invalid options and oversized frames',
    kind: 'wrong-input',
    covers: ['createGrpcServer', 'createGrpcClient', 'createGrpcFrameDecoder']
  },
  async ({ lib }) => {
    await failsWith(() => lib.createGrpcServer({ maxMessageBytes: NaN }), /positive integer/);
    await failsWith(() => lib.createGrpcClient('ftp://127.0.0.1:1'), /Unsupported target protocol/);
    await failsWith(() => lib.createGrpcFrameDecoder(4, () => {}).push(new Uint8Array([0, 0, 0, 0, 99])), /exceeds limit/);
  }
);
