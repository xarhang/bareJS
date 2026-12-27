import { describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import {
  GrpcError,
  GrpcStatus,
  createGrpcClient,
  createGrpcFrameDecoder,
  createGrpcServer,
  formatGrpcTimeout,
  frameGrpcMessage,
  parseGrpcTimeout,
  proto,
  toProto
} from '../src/grpc';

// Test-only self-signed localhost EC P-256 certificate (CN=localhost, SAN=DNS:localhost,IP:127.0.0.1, valid until 2036).
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQggupBn/d5Fbswqcmo
shLP8KVMRa+iooELNKlq//d2wSChRANCAATbZV6fgGwKDXI0oxNy9NhIyIQoP8eN
IiUFIMSlY7hvwgJzh7hbyr0rm4SOhEzFoBezfdV2GFNCcW1UmyRywsCJ
-----END PRIVATE KEY-----`;

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUVEH0iRBjMLuCv2sUAKHckveExVEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyNzA1MjYzNFoXDTM2MTIyNDA1
MjYzNFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE22Ven4BsCg1yNKMTcvTYSMiEKD/HjSIlBSDEpWO4b8ICc4e4W8q9K5uE
joRMxaAXs33VdhhTQnFtVJskcsLAiaNvMG0wHQYDVR0OBBYEFJO2/74XaAgq6bl2
1pf9vIXfOeldMB8GA1UdIwQYMBaAFJO2/74XaAgq6bl21pf9vIXfOeldMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIGE61vgfQZ+MzIrl6g+1JuQUucJf2fpyGcC+Opn6Imh7AiBXh+vk
E2JjRpu7aWiBqHefEnd9s356h65F2Rim7/5gOw==
-----END CERTIFICATE-----`;

const StatusEnum = { UNKNOWN: 0, ACTIVE: 1, PAUSED: 2 } as const;

const NestedMsg = proto.message(
  {
    label: proto.string(1),
    count: proto.int32(2)
  },
  'NestedMsg'
);

const KitchenSink = proto.message(
  {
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
    text: proto.string(14),
    raw: proto.bytes(15),
    status: proto.enum(16, StatusEnum),
    nested: proto.nested(17, NestedMsg),
    optInt: proto.optional(proto.int32(18)),
    nums: proto.repeated(proto.int32(19)),
    tags: proto.repeated(proto.string(20)),
    meta: proto.map(21, proto.string(1), proto.int32(2))
  },
  'KitchenSink'
);

const SumRequest = proto.message({ a: proto.int32(1), b: proto.int32(2) }, 'SumRequest');
const SumReply = proto.message({ result: proto.int32(1) }, 'SumReply');
const BigMsg = proto.message({ data: proto.bytes(1) }, 'BigMsg');

const NodeMsg: any = proto.message(
  {
    name: proto.string(1)
  },
  'NodeMsg'
);

describe('barejs/grpc proto3 codec', () => {
  it('round-trips all scalar and composite Proto3 types including Lao UTF-8', () => {
    const input = {
      i32: -42,
      i64: -9_007_199_254_740_993n,
      u32: 4_000_000_000,
      u64: 18_446_744_073_709_551_615n,
      s32: -123_456,
      s64: -987_654_321_012_345n,
      f32: 123456,
      f64: 999999999999n,
      sf32: -777,
      sf64: -888888888888n,
      flt: 1.5,
      dbl: Math.PI,
      flag: true,
      text: 'ສະບາຍດີ BareJS gRPC! 🚀',
      raw: new Uint8Array([0, 1, 2, 254, 255]),
      status: StatusEnum.PAUSED,
      nested: { label: 'inner', count: 7 },
      optInt: 0,
      nums: [1, -2, 300, 0],
      tags: ['alpha', 'beta'],
      meta: { one: 1, two: -2 }
    };

    const bytes = KitchenSink.encode(input);
    const decoded = KitchenSink.decode(bytes);
    expect(decoded.i32).toBe(-42);
    expect(decoded.i64).toBe(-9_007_199_254_740_993n);
    expect(decoded.u32).toBe(4_000_000_000);
    expect(decoded.u64).toBe(18_446_744_073_709_551_615n);
    expect(decoded.s32).toBe(-123_456);
    expect(decoded.s64).toBe(-987_654_321_012_345n);
    expect(decoded.f32).toBe(123456);
    expect(decoded.f64).toBe(999999999999n);
    expect(decoded.sf32).toBe(-777);
    expect(decoded.sf64).toBe(-888888888888n);
    expect(decoded.flt).toBe(1.5);
    expect(decoded.dbl).toBe(Math.PI);
    expect(decoded.flag).toBe(true);
    expect(decoded.text).toBe('ສະບາຍດີ BareJS gRPC! 🚀');
    expect(Array.from(decoded.raw)).toEqual([0, 1, 2, 254, 255]);
    expect(decoded.status).toBe(StatusEnum.PAUSED);
    expect(decoded.nested).toEqual({ label: 'inner', count: 7 });
    expect(decoded.optInt).toBe(0);
    expect(decoded.nums).toEqual([1, -2, 300, 0]);
    expect(decoded.tags).toEqual(['alpha', 'beta']);
    expect(decoded.meta).toEqual({ one: 1, two: -2 });
  });

  it('omits zero defaults on the wire and decodes negative int32 as 10-byte varint', () => {
    const empty = SumRequest.encode({ a: 0, b: 0 });
    expect(empty.byteLength).toBe(0);
    expect(SumRequest.decode(empty)).toEqual({ a: 0, b: 0 });

    const exact = SumRequest.encode({ a: 1, b: 2 });
    expect(Array.from(exact)).toEqual([0x08, 0x01, 0x10, 0x02]);

    const neg = SumRequest.encode({ a: -1, b: 0 });
    // tag 0x08 + 10-byte two's-complement -1
    expect(neg.byteLength).toBe(11);
    expect(SumRequest.decode(neg)).toEqual({ a: -1, b: 0 });
  });

  it('skips unknown fields and blocks prototype pollution in map keys', () => {
    // field 99 varint 123, then field 1 int32 42
    const withUnknown = new Uint8Array([0x98, 0x06, 0x7b, 0x08, 0x2a]);
    expect(SumRequest.decode(withUnknown)).toEqual({ a: 42, b: 0 });

    const poisoned = KitchenSink.encode({
      ...KitchenSink.decode(new Uint8Array(0)),
      meta: { __proto__: 99, ok: 5 }
    });
    const decoded = KitchenSink.decode(poisoned);
    expect(Object.prototype.hasOwnProperty.call(decoded.meta, '__proto__')).toBe(false);
    expect(({} as any).polluted).toBeUndefined();
    expect(decoded.meta.ok).toBe(5);
  });

  it('rejects invalid, reserved, and duplicate field numbers', () => {
    expect(() => proto.int32(0)).toThrow();
    expect(() => proto.int32(-1)).toThrow();
    expect(() => proto.int32(19000)).toThrow();
    expect(() => proto.int32(19999)).toThrow();
    expect(() => proto.int32(536_870_912)).toThrow();
    expect(() => proto.message({ a: proto.int32(1), b: proto.int32(1) })).toThrow(/Duplicate/);
    expect(() => proto.map(1, proto.bytes(1), proto.string(2))).toThrow();
    expect(() => proto.repeated(proto.repeated(proto.int32(1)))).toThrow();
  });

  it('enforces maxDepth against deeply nested messages', () => {
    const Wrap: any = proto.message({ child: proto.nested(1, { encode: () => new Uint8Array(0), decode: () => ({}) }) });
    // Self-recursive codec using field 1 length-delimited wrapper
    let nested = new Uint8Array([0x08, 0x01]);
    for (let i = 0; i < 6; i++) {
      const next = new Uint8Array(2 + nested.byteLength);
      next[0] = 0x0a;
      next[1] = nested.byteLength;
      next.set(nested, 2);
      nested = next;
    }
    const Recursive: any = {
      name: 'Rec',
      encode: (v: any) => NodeMsg.encode(v),
      decode: (b: Uint8Array, opts?: { maxDepth?: number }) => {
        if ((opts?.maxDepth ?? 32) <= 0) throw new Error('maxDepth exceeded');
        if (b[0] === 0x0a) return Recursive.decode(b.subarray(2), { maxDepth: (opts?.maxDepth ?? 32) - 1 });
        return {};
      }
    };
    const Outer = proto.message({ inner: proto.nested(1, Recursive) });
    expect(() => Outer.decode(nested, { maxDepth: 3 })).toThrow(/maxDepth/);
    expect(Wrap).toBeDefined();
  });

  it('generates valid proto3 IDL with toProto()', () => {
    const idl = toProto(
      {
        'benchmark.BenchmarkService': {
          GetSum: { kind: 'unary', request: SumRequest, response: SumReply },
          EchoDouble: { kind: 'bidi-stream', request: SumRequest, response: SumReply }
        }
      },
      'benchmark'
    );
    expect(idl).toContain('syntax = "proto3";');
    expect(idl).toContain('package benchmark;');
    expect(idl).toContain('message SumRequest');
    expect(idl).toContain('rpc GetSum (SumRequest) returns (SumReply);');
    expect(idl).toContain('rpc EchoDouble (stream SumRequest) returns (stream SumReply);');
  });
});

describe('barejs/grpc framing and timeout helpers', () => {
  it('handles split and coalesced frames and rejects oversized or compressed frames', () => {
    const f1 = frameGrpcMessage(SumRequest.encode({ a: 1, b: 2 }));
    const f2 = frameGrpcMessage(SumRequest.encode({ a: 9, b: 10 }));
    const combined = new Uint8Array(f1.byteLength + f2.byteLength);
    combined.set(f1, 0);
    combined.set(f2, f1.byteLength);

    const out: Array<{ a: number; b: number }> = [];
    const dec = createGrpcFrameDecoder(1024, (p) => out.push(SumRequest.decode(p)));
    // Feed byte-by-byte to test split chunk reassembly
    for (let i = 0; i < combined.byteLength; i++) {
      dec.push(combined.subarray(i, i + 1));
    }
    expect(dec.hasIncomplete()).toBe(false);
    expect(out).toEqual([
      { a: 1, b: 2 },
      { a: 9, b: 10 }
    ]);

    const hugeHeader = new Uint8Array([0, 0x00, 0x01, 0x00, 0x00]); // 65536 bytes
    const limitDec = createGrpcFrameDecoder(100, () => {});
    expect(() => limitDec.push(hugeHeader)).toThrow(GrpcError);
    try {
      limitDec.push(hugeHeader);
    } catch (err) {
      expect((err as GrpcError).status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
    }

    const compressed = new Uint8Array([1, 0, 0, 0, 0]);
    const compDec = createGrpcFrameDecoder(1024, () => {});
    try {
      compDec.push(compressed);
      expect(true).toBe(false);
    } catch (err) {
      expect((err as GrpcError).status).toBe(GrpcStatus.UNIMPLEMENTED);
    }
  });

  it('parses and formats grpc-timeout values', () => {
    expect(parseGrpcTimeout('2H')).toBe(7_200_000);
    expect(parseGrpcTimeout('3M')).toBe(180_000);
    expect(parseGrpcTimeout('5S')).toBe(5_000);
    expect(parseGrpcTimeout('250m')).toBe(250);
    expect(parseGrpcTimeout('1500u')).toBe(2);
    expect(parseGrpcTimeout('1000000n')).toBe(1);
    expect(parseGrpcTimeout(undefined)).toBeUndefined();
    expect(parseGrpcTimeout('bad')).toBeUndefined();
    expect(formatGrpcTimeout(150)).toBe('150m');
  });
});

describe('barejs/grpc server & typed client E2E', () => {
  const buildService = (state: { aborted: number }) => ({
    GetSum: {
      kind: 'unary' as const,
      request: SumRequest,
      response: SumReply,
      handler: ({ a, b }: { a: number; b: number }) => ({ result: (a + b) | 0 })
    },
    CountUp: {
      kind: 'server-stream' as const,
      request: SumRequest,
      response: SumReply,
      handler: async function* ({ a }: { a: number }) {
        for (let i = 1; i <= a; i++) yield { result: i };
      }
    },
    SumStream: {
      kind: 'client-stream' as const,
      request: SumRequest,
      response: SumReply,
      handler: async (stream: AsyncIterable<{ a: number; b: number }>) => {
        let sum = 0;
        for await (const msg of stream) sum = (sum + msg.a) | 0;
        return { result: sum };
      }
    },
    EchoDouble: {
      kind: 'bidi-stream' as const,
      request: SumRequest,
      response: SumReply,
      handler: async function* (stream: AsyncIterable<{ a: number; b: number }>) {
        for await (const msg of stream) yield { result: (msg.a * 2) | 0 };
      }
    },
    SlowCall: {
      kind: 'unary' as const,
      request: SumRequest,
      response: SumReply,
      handler: ({ a }: { a: number }, ctx: any) =>
        new Promise<{ result: number }>((resolve, reject) => {
          const t = setTimeout(() => resolve({ result: a }), a > 0 ? a : 2000);
          ctx.signal.addEventListener(
            'abort',
            () => {
              state.aborted++;
              clearTimeout(t);
              reject(ctx.signal.reason ?? new GrpcError(GrpcStatus.CANCELLED, 'aborted'));
            },
            { once: true }
          );
        })
    },
    FailInternal: {
      kind: 'unary' as const,
      request: SumRequest,
      response: SumReply,
      handler: () => {
        throw new Error('secret-db-password');
      }
    },
    EchoBig: {
      kind: 'unary' as const,
      request: BigMsg,
      response: BigMsg,
      handler: (req: { data: Uint8Array }) => req
    }
  });

  it('supports unary, server/client/bidi full-duplex streaming, deadlines, cancel, and typed proxies over h2c', async () => {
    const state = { aborted: 0 };
    const svc = buildService(state);
    const server = createGrpcServer({ maxMessageBytes: 1024 })
      .use(async (ctx, next) => {
        if (ctx.metadata['x-deny'] === '1') {
          throw new GrpcError(GrpcStatus.UNAUTHENTICATED, 'Missing token');
        }
        ctx.responseMetadata['x-grpc-by'] = 'barejs';
        await next();
      })
      .service('benchmark.BenchmarkService', svc);

    const listening = await server.listen(0, { host: '127.0.0.1' });
    const client = createGrpcClient(`http://127.0.0.1:${listening.port}`, {
      services: { 'benchmark.BenchmarkService': svc }
    });

    try {
      const api = client.services['benchmark.BenchmarkService'];

      // Unary
      expect(await api.GetSum({ a: 1, b: 2 })).toEqual({ result: 3 });
      expect(await api.GetSum({ a: -5, b: 12 })).toEqual({ result: 7 });
      expect(await api.GetSum({ a: 0, b: 0 })).toEqual({ result: 0 });

      // Auth interceptor refusal
      await expect(api.GetSum({ a: 1, b: 2 }, { metadata: { 'x-deny': '1' } })).rejects.toThrow(/Missing token/);
      try {
        await api.GetSum({ a: 1, b: 2 }, { metadata: { 'x-deny': '1' } });
      } catch (err) {
        expect((err as GrpcError).status).toBe(GrpcStatus.UNAUTHENTICATED);
      }

      // Unimplemented method
      try {
        await client.unary('/benchmark.BenchmarkService/Nope', SumRequest, SumReply, { a: 0, b: 0 });
        expect(true).toBe(false);
      } catch (err) {
        expect((err as GrpcError).status).toBe(GrpcStatus.UNIMPLEMENTED);
      }

      // Server streaming
      const counted: number[] = [];
      for await (const msg of api.CountUp({ a: 5, b: 0 })) counted.push(msg.result);
      expect(counted).toEqual([1, 2, 3, 4, 5]);

      // Client streaming
      const cs = api.SumStream();
      for (const n of [10, 20, 30, 40, -5]) cs.send({ a: n, b: 0 });
      expect(await cs.end()).toEqual({ result: 95 });

      // True full-duplex bidi streaming (receive each reply BEFORE calling end())
      const bidi = api.EchoDouble();
      const it = bidi[Symbol.asyncIterator]();
      for (const n of [1, 7, -3]) {
        bidi.send({ a: n, b: 0 });
        const next = await it.next();
        expect(next.done).toBe(false);
        expect(next.value).toEqual({ result: n * 2 });
      }
      bidi.end();
      expect((await it.next()).done).toBe(true);

      // Deadline
      try {
        await api.SlowCall({ a: 2000, b: 0 }, { timeoutMs: 80 });
        expect(true).toBe(false);
      } catch (err) {
        expect(err).toBeInstanceOf(GrpcError);
        expect([GrpcStatus.DEADLINE_EXCEEDED, GrpcStatus.CANCELLED]).toContain((err as GrpcError).status);
      }

      // Cancellation
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 60);
      try {
        await api.SlowCall({ a: 2000, b: 0 }, { signal: ac.signal });
        expect(true).toBe(false);
      } catch (err) {
        expect((err as GrpcError).status).toBe(GrpcStatus.CANCELLED);
      }
      await new Promise((r) => setTimeout(r, 80));
      expect(state.aborted).toBeGreaterThanOrEqual(2);

      // Oversized message rejected with RESOURCE_EXHAUSTED
      try {
        await api.EchoBig({ data: new Uint8Array(2048) });
        expect(true).toBe(false);
      } catch (err) {
        expect((err as GrpcError).status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
      }

      // Production error redaction
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await api.FailInternal({ a: 0, b: 0 });
        expect(true).toBe(false);
      } catch (err) {
        expect((err as GrpcError).status).toBe(GrpcStatus.INTERNAL);
        expect((err as GrpcError).details).not.toContain('secret-db-password');
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    } finally {
      await client.close();
      await listening.stop();
    }
  });

  it('works over TLS with h2 ALPN', async () => {
    const svc = buildService({ aborted: 0 });
    const server = createGrpcServer().service('benchmark.BenchmarkService', svc);
    const listening = await server.listen(0, {
      host: '127.0.0.1',
      tls: { key: TEST_KEY, cert: TEST_CERT }
    });
    const client = createGrpcClient(`https://127.0.0.1:${listening.port}`, {
      tls: { ca: TEST_CERT, servername: 'localhost' },
      services: { 'benchmark.BenchmarkService': svc }
    });
    try {
      expect(await client.services['benchmark.BenchmarkService'].GetSum({ a: 21, b: 21 })).toEqual({ result: 42 });
    } finally {
      await client.close();
      await listening.stop();
    }
  });

  it('rejects non-gRPC content-type cleanly', async () => {
    const server = createGrpcServer().service('benchmark.BenchmarkService', buildService({ aborted: 0 }));
    const listening = await server.listen(0, { host: '127.0.0.1' });
    const session = http2.connect(`http://127.0.0.1:${listening.port}`);
    try {
      const headers = await new Promise<http2.IncomingHttpHeaders>((resolve, reject) => {
        const s = session.request({
          ':method': 'POST',
          ':path': '/benchmark.BenchmarkService/GetSum',
          'content-type': 'application/json'
        });
        s.on('response', resolve);
        s.on('error', reject);
        s.end('{}');
      });
      expect(headers['grpc-status']).toBe(String(GrpcStatus.INVALID_ARGUMENT));
    } finally {
      session.close();
      await listening.stop();
    }
  });

  it('validates invalid options', () => {
    expect(() => createGrpcServer({ maxMessageBytes: NaN })).toThrow();
    expect(() => createGrpcServer({ maxDepth: 0 })).toThrow();
    expect(() => createGrpcServer({ maxConcurrentStreams: -5 })).toThrow();
    expect(() => createGrpcClient('ftp://127.0.0.1:5000')).toThrow();
    expect(() => createGrpcClient('http://127.0.0.1:5000', { timeoutMs: 0 })).toThrow();
  });
});
