import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { resolve } from 'node:path';
import { BareJS } from '../src/core/bare';
import { bareAuth, createToken } from '../src/security/auth';
import { csrf } from '../src/security/csrf';
import { rateLimit } from '../src/security/rateLimit';
import {
  DEFAULT_MAX_MESSAGE_BYTES,
  GrpcError,
  GrpcStatus,
  assertGrpcRuntime,
  createGrpcFrameDecoder,
  createGrpcServer,
  decodeGrpcMessage,
  defineService,
  formatGrpcTimeout,
  frameGrpcMessage,
  grpc,
  httpStatusToGrpcStatus,
  parseGrpcTimeout,
  proto,
  toProto
} from '../src/grpc';

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const describeGrpc = isDeno ? describe.skip : describe;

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

const SECRET = 'grpc-test-jwt-secret-0123456789abcdef';

const StatusEnum = { UNKNOWN: 0, ACTIVE: 1, PAUSED: 2 } as const;
const OtherEnum = { NONE: 0, HIGH: 1 } as const;

const NestedMsg = proto.message(
  {
    label: proto.string(1),
    count: proto.int32(2)
  },
  'NestedMsg'
);

const SumRequest = proto.message({ a: proto.int32(1), b: proto.int32(2) }, 'SumRequest');
const SumReply = proto.message({ result: proto.int32(1), user: proto.string(2) }, 'SumReply');
const ChunkMsg = proto.message({ data: proto.bytes(1) }, 'ChunkMsg');

interface RawGrpcResponse {
  status: number;
  message: string;
  messages: Uint8Array[];
  headers: http2.IncomingHttpHeaders;
}

async function waitForPort(plugin: { port: number | undefined }): Promise<number> {
  for (let i = 0; i < 400; i++) {
    if (plugin.port && plugin.port > 0) return plugin.port;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('gRPC companion server did not bind');
}

async function waitForHttpPort(app: any, handle: any): Promise<number> {
  for (let i = 0; i < 400; i++) {
    const addr = typeof handle?.address === 'function' ? handle.address() : handle?.address;
    const port = Number(handle?.port ?? addr?.port ?? app?.server?.port ?? app?.server?.raw?.port ?? 0);
    if (port > 0) return port;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('HTTP server did not bind');
}

function openSession(port: number, tls = false): http2.ClientHttp2Session {
  const session = http2.connect(
    `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    tls ? { ca: TEST_CERT, servername: 'localhost' } : {}
  );
  session.on('error', () => {});
  return session;
}

function sendGrpcCall(
  session: http2.ClientHttp2Session,
  path: string,
  frames: Uint8Array[],
  extraHeaders: http2.OutgoingHttpHeaders = {}
): Promise<RawGrpcResponse> {
  return new Promise((resolve, reject) => {
    const req = session.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/grpc',
      te: 'trailers',
      ...extraHeaders
    });
    let resHeaders: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders = {};
    const messages: Uint8Array[] = [];
    let decodeErr: unknown;
    const decoder = createGrpcFrameDecoder(16 * 1024 * 1024, (payload) => {
      messages.push(payload.slice());
    });

    req.on('response', (h) => {
      resHeaders = h;
    });
    req.on('trailers', (t) => {
      trailers = t;
    });
    req.on('data', (chunk: Uint8Array) => {
      if (decodeErr) return;
      try {
        decoder.push(chunk);
      } catch (err) {
        decodeErr = err;
      }
    });
    req.on('error', reject);
    req.on('end', () => {
      if (decodeErr) {
        reject(decodeErr);
        return;
      }
      const rawStatus = trailers['grpc-status'] ?? resHeaders['grpc-status'] ?? '0';
      const rawMsg = trailers['grpc-message'] ?? resHeaders['grpc-message'] ?? '';
      resolve({
        status: Number(rawStatus),
        message: decodeGrpcMessage(String(rawMsg)),
        messages,
        headers: resHeaders
      });
    });

    for (const f of frames) req.write(f);
    req.end();
  });
}

describeGrpc('barejs/grpc', () => {
  it('validates runtime version requirements (Bun >= 1.5, Node.js, refuses Edge)', () => {
    expect(() => assertGrpcRuntime('1.2.14', '22.0.0')).toThrow(/Bun 1\.5\.0/);
    expect(() => assertGrpcRuntime('1.4.9', '22.0.0')).toThrow(/Bun 1\.5\.0/);
    expect(() => assertGrpcRuntime('1.5.0', '24.0.0')).not.toThrow();
    expect(() => assertGrpcRuntime('1.6.2', undefined)).not.toThrow();
    expect(() => assertGrpcRuntime(undefined, '22.23.5')).not.toThrow();
    expect(() => assertGrpcRuntime(undefined, undefined)).toThrow(/edge/i);
  });

  it('maps HTTP statuses to standard gRPC status codes', () => {
    expect(httpStatusToGrpcStatus(401)).toBe(GrpcStatus.UNAUTHENTICATED);
    expect(httpStatusToGrpcStatus(403)).toBe(GrpcStatus.PERMISSION_DENIED);
    expect(httpStatusToGrpcStatus(429)).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
    expect(httpStatusToGrpcStatus(400)).toBe(GrpcStatus.INVALID_ARGUMENT);
    expect(httpStatusToGrpcStatus(404)).toBe(GrpcStatus.NOT_FOUND);
    expect(httpStatusToGrpcStatus(503)).toBe(GrpcStatus.UNAVAILABLE);
    expect(httpStatusToGrpcStatus(500)).toBe(GrpcStatus.INTERNAL);
  });

  it('round-trips all Proto3 types, rejects bad UTF-8, >10-byte varints, deep nesting, and __proto__ keys', () => {
    // Field 1 collision test is avoided in KitchenSink by testing distinct enum values
    const Schema = proto.message(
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
      'FullMsg'
    );

    const sample = {
      i32: -42,
      i64: -9007199254740993n,
      u32: 4_000_000_000,
      u64: 18446744073709551615n,
      s32: -12345,
      s64: -9876543210123456n,
      f32: 0xdeadbeef,
      f64: 0x0123456789abcdefbn,
      sf32: -777,
      sf64: -88888888888n,
      flt: 1.5,
      dbl: Math.PI,
      flag: true,
      text: 'ສະບາຍດີ BareJS gRPC',
      raw: new Uint8Array([1, 2, 3, 255]),
      status: StatusEnum.ACTIVE,
      nested: { label: 'inner', count: 7 },
      optInt: 0,
      nums: [1, -2, 300],
      tags: ['alpha', 'beta'],
      meta: { a: 1, b: -2 }
    };

    const decoded = Schema.decode(Schema.encode(sample));
    expect(decoded.i32).toBe(sample.i32);
    expect(decoded.i64).toBe(sample.i64);
    expect(decoded.u32).toBe(sample.u32);
    expect(decoded.u64).toBe(sample.u64);
    expect(decoded.s32).toBe(sample.s32);
    expect(decoded.s64).toBe(sample.s64);
    expect(decoded.f32).toBe(sample.f32);
    expect(decoded.f64).toBe(sample.f64);
    expect(decoded.sf32).toBe(sample.sf32);
    expect(decoded.sf64).toBe(sample.sf64);
    expect(decoded.flt).toBe(sample.flt);
    expect(decoded.dbl).toBe(sample.dbl);
    expect(decoded.flag).toBe(true);
    expect(decoded.text).toBe(sample.text);
    expect(Array.from(decoded.raw)).toEqual([1, 2, 3, 255]);
    expect(decoded.status).toBe(StatusEnum.ACTIVE);
    expect(decoded.nested).toEqual({ label: 'inner', count: 7 });
    expect(decoded.optInt).toBe(0);
    expect(decoded.nums).toEqual([1, -2, 300]);
    expect(decoded.tags).toEqual(['alpha', 'beta']);
    expect(decoded.meta).toEqual({ a: 1, b: -2 });

    // Strict UTF-8 rejection
    const badUtf8 = new Uint8Array([(14 << 3) | 2, 2, 0xff, 0xfe]);
    expect(() => Schema.decode(badUtf8)).toThrow();

    // 10th-byte varint overflow (b = 0x02 at shift 63 exceeds uint64 max)
    const overflow10 = new Uint8Array([
      (4 << 3) | 0,
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02
    ]);
    expect(() => Schema.decode(overflow10)).toThrow(/overflow/i);

    // 11-byte varint overflow
    const overflow11 = new Uint8Array([
      (4 << 3) | 0,
      0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01
    ]);
    expect(() => Schema.decode(overflow11)).toThrow(/overflow/i);

    // Prototype pollution key filtered in map
    const mapMsg = proto.message({ m: proto.map(1, proto.string(1), proto.string(2)) });
    const entry = proto.message({ k: proto.string(1), v: proto.string(2) }).encode({ k: '__proto__', v: 'evil' });
    const encodedMap = new Uint8Array([(1 << 3) | 2, entry.byteLength, ...entry]);
    const parsedMap = mapMsg.decode(encodedMap);
    expect(Object.prototype.hasOwnProperty.call(parsedMap.m, '__proto__')).toBe(false);
    expect(({} as any).polluted).toBeUndefined();

    // Nesting depth guard
    const deep: any = { child: undefined };
    const NodeSchema: any = proto.message({ name: proto.string(1), child: proto.nested(2, { encode: (v: any) => NodeSchema.encode(v), decode: (b: Uint8Array, o: any) => NodeSchema.decode(b, o) }) });
    let obj: any = { name: 'leaf' };
    for (let i = 0; i < 40; i++) obj = { name: `n${i}`, child: obj };
    expect(() => NodeSchema.decode(NodeSchema.encode(obj), { maxDepth: 32 })).toThrow(/maxDepth/);
    void deep;

    // Distinct enums on the same field number get distinct names in toProto()
    const A = proto.message({ e: proto.enum(1, StatusEnum) }, 'A');
    const B = proto.message({ e: proto.enum(1, OtherEnum) }, 'B');
    const idl = toProto([defineService('Test', { Call: { request: A, response: B, handler: () => ({ e: 0 }) } })], 'demo');
    expect(idl).toContain('syntax = "proto3";');
    expect(idl).toContain('enum Enum_1 {');
    expect(idl).toContain('enum Enum_1_2 {');
  });

  it('parses and formats grpc-timeout headers and checks framing limits before buffering', () => {
    expect(parseGrpcTimeout('100m')).toBe(100);
    expect(parseGrpcTimeout('2S')).toBe(2000);
    expect(parseGrpcTimeout('1M')).toBe(60_000);
    expect(parseGrpcTimeout('1H')).toBe(3_600_000);
    expect(parseGrpcTimeout('bad')).toBeUndefined();
    expect(formatGrpcTimeout(50)).toBe('50m');

    // Compression flag 1 -> UNIMPLEMENTED immediately from 5 bytes
    const d1 = createGrpcFrameDecoder(DEFAULT_MAX_MESSAGE_BYTES, () => {});
    expect(() => d1.push(new Uint8Array([1, 0, 0, 0, 1]))).toThrow(GrpcError);
    try {
      d1.push(new Uint8Array([1, 0, 0, 0, 1]));
    } catch (e: any) {
      expect(e.status).toBe(GrpcStatus.UNIMPLEMENTED);
    }

    // Invalid compression flag 2 -> INTERNAL immediately
    const d2 = createGrpcFrameDecoder(DEFAULT_MAX_MESSAGE_BYTES, () => {});
    try {
      d2.push(new Uint8Array([2, 0, 0, 0, 1]));
    } catch (e: any) {
      expect(e.status).toBe(GrpcStatus.INTERNAL);
    }

    // Oversized length prefix (> 4 MiB) rejected immediately from 5 bytes without buffering body
    const d3 = createGrpcFrameDecoder(DEFAULT_MAX_MESSAGE_BYTES, () => {});
    const oversizedHeader = new Uint8Array([0, 0x00, 0x40, 0x00, 0x01]); // 4 MiB + 1
    try {
      d3.push(oversizedHeader);
      expect.unreachable('should have thrown RESOURCE_EXHAUSTED');
    } catch (e: any) {
      expect(e.status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
    }
    expect(d3.hasIncomplete()).toBe(false);
  });

  it('app.use(grpc()) runs middleware before grpc(), bypasses csrf() safely, and blocks unauth/forbidden/429 before handler', async () => {
    let handlerCalls = 0;
    const calc = defineService('demo.Calc', {
      Add: {
        request: SumRequest,
        response: SumReply,
        handler(req: { a: number; b: number }, ctx) {
          handlerCalls++;
          return { result: req.a + req.b, user: String((ctx.user as any)?.sub ?? '') };
        }
      },
      Forbidden: {
        request: SumRequest,
        response: SumReply,
        handler() {
          handlerCalls++;
          return { result: 0, user: '' };
        }
      },
      SecretFail: {
        request: SumRequest,
        response: SumReply,
        handler() {
          throw new Error('SUPER_SECRET_DB_PASSWORD');
        }
      },
      CustomFail: {
        request: SumRequest,
        response: SumReply,
        handler() {
          throw new GrpcError(GrpcStatus.FAILED_PRECONDITION, 'account locked');
        }
      }
    });

    const app = new BareJS();
    app.use(csrf());
    app.use(bareAuth(SECRET));
    app.use((ctx, next) => {
      if (new URL(ctx.req.url).pathname.endsWith('/Forbidden')) {
        return new Response(JSON.stringify({ message: 'no access' }), {
          status: 403,
          headers: { 'content-type': 'application/json' }
        });
      }
      return next();
    });
    const plugin = grpc({ port: 0, services: [calc] });
    app.use(plugin);
    app.post('/http-only', () => ({ ok: true }));

    const httpHandle = app.listen(0, '127.0.0.1', false);
    const httpPort = await waitForHttpPort(app, httpHandle);
    const grpcPort = await waitForPort(plugin);
    const token = await createToken({ sub: 'sar-user' }, SECRET);
    const session = openSession(grpcPort);

    try {
      // HTTP POST without Origin is still blocked by csrf()
      const httpRes = await fetch(`http://127.0.0.1:${httpPort}/http-only`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` }
      });
      expect(httpRes.status).toBe(403);

      const reqFrame = frameGrpcMessage(SumRequest.encode({ a: 19, b: 23 }));

      // Missing token -> UNAUTHENTICATED, handler not called
      const noTok = await sendGrpcCall(session, '/demo.Calc/Add', [reqFrame]);
      expect(noTok.status).toBe(GrpcStatus.UNAUTHENTICATED);
      expect(handlerCalls).toBe(0);

      // Invalid token -> UNAUTHENTICATED, handler not called
      const badTok = await sendGrpcCall(session, '/demo.Calc/Add', [reqFrame], {
        authorization: 'Bearer not-a-valid-token'
      });
      expect(badTok.status).toBe(GrpcStatus.UNAUTHENTICATED);
      expect(handlerCalls).toBe(0);

      // Forbidden (403) -> PERMISSION_DENIED, handler not called
      const denied = await sendGrpcCall(session, '/demo.Calc/Forbidden', [reqFrame], {
        authorization: `Bearer ${token}`
      });
      expect(denied.status).toBe(GrpcStatus.PERMISSION_DENIED);
      expect(handlerCalls).toBe(0);

      // Valid token (no Origin header) -> OK, csrf() bypassed, ctx.user forwarded
      const ok = await sendGrpcCall(session, '/demo.Calc/Add', [reqFrame], {
        authorization: `Bearer ${token}`
      });
      expect(ok.status).toBe(GrpcStatus.OK);
      expect(handlerCalls).toBe(1);
      expect(SumReply.decode(ok.messages[0]!)).toEqual({ result: 42, user: 'sar-user' });

      // Plain Error -> INTERNAL with generic message (secret NOT leaked)
      const secErr = await sendGrpcCall(session, '/demo.Calc/SecretFail', [reqFrame], {
        authorization: `Bearer ${token}`
      });
      expect(secErr.status).toBe(GrpcStatus.INTERNAL);
      expect(secErr.message).toBe('Internal error');
      expect(secErr.message).not.toContain('SECRET');

      // GrpcError -> exact status + details
      const customErr = await sendGrpcCall(session, '/demo.Calc/CustomFail', [reqFrame], {
        authorization: `Bearer ${token}`
      });
      expect(customErr.status).toBe(GrpcStatus.FAILED_PRECONDITION);
      expect(customErr.message).toBe('account locked');

      // Unknown method -> UNIMPLEMENTED
      const missing = await sendGrpcCall(session, '/demo.Calc/NoSuch', [reqFrame], {
        authorization: `Bearer ${token}`
      });
      expect(missing.status).toBe(GrpcStatus.UNIMPLEMENTED);
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('maps rateLimit 429 to RESOURCE_EXHAUSTED before handler runs', async () => {
    let calls = 0;
    const svc = defineService('demo.Limit', {
      Ping: {
        request: SumRequest,
        response: SumReply,
        handler() {
          calls++;
          return { result: calls, user: '' };
        }
      }
    });
    const app = new BareJS();
    app.use(rateLimit({ max: 1, windowMs: 60_000 }));
    const plugin = grpc({ port: 0, services: [svc] });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const port = await waitForPort(plugin);
    const session = openSession(port);
    try {
      const f = frameGrpcMessage(SumRequest.encode({ a: 1, b: 2 }));
      const first = await sendGrpcCall(session, '/demo.Limit/Ping', [f]);
      expect(first.status).toBe(GrpcStatus.OK);
      const second = await sendGrpcCall(session, '/demo.Limit/Ping', [f]);
      expect(second.status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
      expect(calls).toBe(1);
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('supports TLS h2, all 3 streaming modes, deadline and client cancel on one AbortSignal', async () => {
    let cancelAborted = false;
    let deadlineAborted = false;

    const svc = defineService('demo.Stream', {
      ServerStream: {
        kind: 'server-stream',
        request: SumRequest,
        response: SumReply,
        async *handler(req: { a: number; b: number }) {
          for (let i = 0; i < req.a; i++) yield { result: i + req.b, user: '' };
        }
      },
      ClientStream: {
        kind: 'client-stream',
        request: SumRequest,
        response: SumReply,
        async handler(input: AsyncIterable<{ a: number; b: number }>) {
          let sum = 0;
          for await (const item of input) sum += item.a + item.b;
          return { result: sum, user: '' };
        }
      },
      BidiStream: {
        kind: 'bidi-stream',
        request: SumRequest,
        response: SumReply,
        async *handler(input: AsyncIterable<{ a: number; b: number }>) {
          for await (const item of input) yield { result: item.a * item.b, user: '' };
        }
      },
      SlowWait: {
        request: SumRequest,
        response: SumReply,
        async handler(req: { a: number }, ctx) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 5000);
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                if (req.a === 1) deadlineAborted = true;
                if (req.a === 2) cancelAborted = true;
                resolve();
              },
              { once: true }
            );
          });
          return { result: 99, user: '' };
        }
      }
    });

    const app = new BareJS();
    const plugin = grpc({
      port: 0,
      services: [svc],
      tls: { key: TEST_KEY, cert: TEST_CERT }
    });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const port = await waitForPort(plugin);
    const session = openSession(port, true);

    try {
      const sRes = await sendGrpcCall(session, '/demo.Stream/ServerStream', [
        frameGrpcMessage(SumRequest.encode({ a: 3, b: 10 }))
      ]);
      expect(sRes.status).toBe(GrpcStatus.OK);
      expect(sRes.messages.map((m) => SumReply.decode(m).result)).toEqual([10, 11, 12]);

      const cRes = await sendGrpcCall(session, '/demo.Stream/ClientStream', [
        frameGrpcMessage(SumRequest.encode({ a: 1, b: 2 })),
        frameGrpcMessage(SumRequest.encode({ a: 3, b: 4 }))
      ]);
      expect(cRes.status).toBe(GrpcStatus.OK);
      expect(SumReply.decode(cRes.messages[0]!).result).toBe(10);

      const bRes = await sendGrpcCall(session, '/demo.Stream/BidiStream', [
        frameGrpcMessage(SumRequest.encode({ a: 2, b: 5 })),
        frameGrpcMessage(SumRequest.encode({ a: 3, b: 7 }))
      ]);
      expect(bRes.status).toBe(GrpcStatus.OK);
      expect(bRes.messages.map((m) => SumReply.decode(m).result)).toEqual([10, 21]);

      // Deadline triggers AbortSignal -> DEADLINE_EXCEEDED
      const dRes = await sendGrpcCall(
        session,
        '/demo.Stream/SlowWait',
        [frameGrpcMessage(SumRequest.encode({ a: 1, b: 0 }))],
        { 'grpc-timeout': '60m' }
      );
      expect(dRes.status).toBe(GrpcStatus.DEADLINE_EXCEEDED);

      // Client RST_STREAM cancel triggers same AbortSignal
      await new Promise<void>((resolve) => {
        const req = session.request({
          ':method': 'POST',
          ':path': '/demo.Stream/SlowWait',
          'content-type': 'application/grpc',
          te: 'trailers'
        });
        req.on('error', () => resolve());
        req.on('close', () => resolve());
        req.write(frameGrpcMessage(SumRequest.encode({ a: 2, b: 0 })));
        setTimeout(() => req.close(http2.constants.NGHTTP2_CANCEL), 40);
      });

      await new Promise((r) => setTimeout(r, 80));
      expect(deadlineAborted).toBe(true);
      expect(cancelAborted).toBe(true);
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('enforces oversized header, Rapid Reset, and graceful app.stop() drain timeout', async () => {
    let activeAborted = false;
    let shutdownFired = false;
    const server = createGrpcServer({
      maxHeaderListBytes: 1024,
      maxRstPerSecond: 10,
      drainTimeoutMs: 120
    }).service('demo.Guard', {
      Ping: {
        request: SumRequest,
        response: SumReply,
        handler: (req: { a: number; b: number }) => ({ result: req.a + req.b, user: '' })
      },
      Hold: {
        request: SumRequest,
        response: SumReply,
        async handler(_req: any, ctx) {
          ctx.shutdownSignal?.addEventListener('abort', () => { shutdownFired = true; }, { once: true });
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 10_000);
            ctx.signal.addEventListener('abort', () => {
              clearTimeout(t);
              activeAborted = true;
              resolve();
            }, { once: true });
          });
          return { result: 0, user: '' };
        }
      }
    });

    const handle = await server.listen(0, { host: '127.0.0.1' });
    const s1 = openSession(handle.port);
    try {
      // Oversized header rejected with RESOURCE_EXHAUSTED or HTTP/2 ENHANCE_YOUR_CALM
      let bigRejected = false;
      try {
        const big = await sendGrpcCall(
          s1,
          '/demo.Guard/Ping',
          [frameGrpcMessage(SumRequest.encode({ a: 1, b: 2 }))],
          { 'x-pad': 'a'.repeat(2048) }
        );
        expect(big.status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
        bigRejected = true;
      } catch (err: any) {
        expect(String(err?.message ?? err)).toMatch(/ENHANCE_YOUR_CALM|RESOURCE_EXHAUSTED|header/i);
        bigRejected = true;
      }
      expect(bigRejected).toBe(true);

      // Rapid Reset flood disconnects abusive session
      const sEvil = openSession(handle.port);
      const evilClosed = new Promise<void>((resolve) => {
        sEvil.once('close', () => resolve());
        sEvil.once('error', () => resolve());
        setTimeout(resolve, 1500);
      });
      for (let i = 0; i < 25; i++) {
        try {
          const r = sEvil.request({
            ':method': 'POST',
            ':path': '/demo.Guard/Ping',
            'content-type': 'application/grpc'
          });
          r.on('error', () => {});
          r.close(http2.constants.NGHTTP2_CANCEL);
        } catch {}
      }
      await evilClosed;

      // Healthy session still serves normally
      const ok = await sendGrpcCall(s1, '/demo.Guard/Ping', [
        frameGrpcMessage(SumRequest.encode({ a: 4, b: 5 }))
      ]);
      expect(ok.status).toBe(GrpcStatus.OK);
      expect(SumReply.decode(ok.messages[0]!).result).toBe(9);
    } finally {
      s1.close();
      await handle.stop(50);
    }

    // Graceful app.stop() fires shutdownSignal and cuts hung call after drainTimeoutMs
    const app = new BareJS();
    const plugin = grpc({
      port: 0,
      drainTimeoutMs: 120,
      services: [
        defineService('demo.Drain', {
          Hold: {
            request: SumRequest,
            response: SumReply,
            async handler(_req: any, ctx) {
              if (ctx.shutdownSignal?.aborted) shutdownFired = true;
              ctx.shutdownSignal?.addEventListener('abort', () => { shutdownFired = true; }, { once: true });
              await new Promise<void>((resolve) => {
                const t = setTimeout(resolve, 5000);
                ctx.signal.addEventListener('abort', () => {
                  clearTimeout(t);
                  activeAborted = true;
                  resolve();
                }, { once: true });
              });
              return { result: 0, user: '' };
            }
          }
        })
      ]
    });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const drainPort = await waitForPort(plugin);
    const s2 = openSession(drainPort);
    const inFlight = sendGrpcCall(s2, '/demo.Drain/Hold', [
      frameGrpcMessage(SumRequest.encode({ a: 1, b: 0 }))
    ]).catch(() => null);
    await new Promise((r) => setTimeout(r, 60));
    const t0 = Date.now();
    await app.stop(false);
    const elapsed = Date.now() - t0;
    await inFlight;
    s2.close();
    expect(shutdownFired).toBe(true);
    expect(activeAborted).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(1500);
  });

  it('stops app with error when gRPC port is already in use (not swallowed by onStart)', async () => {
    const distEntry = resolve('dist/index.js');
    const distGrpc = resolve('dist/grpc.js');
    if (!existsSync(distEntry) || !existsSync(distGrpc)) return;

    const blocker = net.createServer();
    await new Promise<void>((resolveOk) => blocker.listen(0, '127.0.0.1', () => resolveOk()));
    const busyPort = (blocker.address() as net.AddressInfo).port;
    const isBun = typeof (globalThis as any).Bun !== 'undefined';
    const entry = isBun ? './dist/index.js' : './dist/node.js';

    try {
      const script = `
        import { BareJS } from '${entry}';
        import { defineService, grpc, proto } from './dist/grpc.js';
        const M = proto.message({ a: proto.int32(1) });
        const app = new BareJS();
        app.onStart(() => {});
        app.use(grpc({ port: ${busyPort}, services: [defineService('S', { M: { request: M, response: M, handler: (x) => x } })] }));
        app.listen(0, '127.0.0.1', false);
      `;
      const proc = await new Promise<{ code: number | null; stderr: string }>((resolveOk) => {
        const cmd = isBun ? [process.execPath, '-e', script] : [process.execPath, '--input-type=module', '-e', script];
        const child = spawn(cmd[0]!, cmd.slice(1), { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        child.on('close', (code: number | null) => {
          clearTimeout(timer);
          resolveOk({ code, stderr });
        });
      });
      expect(proc.code).not.toBe(0);
      expect(proc.stderr).toMatch(/EADDRINUSE|in use|failed to start|address/i);
    } finally {
      blocker.close();
    }
  });

  it('rejects streaming payloads larger than maxMessageBytes without crashing', async () => {
    const srv = createGrpcServer({ maxMessageBytes: 1024 }).service('demo.Big', {
      Echo: {
        request: ChunkMsg,
        response: ChunkMsg,
        handler: (req: any) => req
      }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      const payload = new Uint8Array(2048).fill(0x41);
      const res = await sendGrpcCall(session, '/demo.Big/Echo', [
        frameGrpcMessage(ChunkMsg.encode({ data: payload }))
      ]);
      expect(res.status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);

      // Compressed frame (flag = 1) must be rejected with UNIMPLEMENTED
      const compressed = await sendGrpcCall(session, '/demo.Big/Echo', [
        new Uint8Array([1, 0, 0, 0, 2, 0x08, 0x01])
      ]);
      expect(compressed.status).toBe(GrpcStatus.UNIMPLEMENTED);
    } finally {
      session.close();
      await handle.stop(50);
    }
  });
});
