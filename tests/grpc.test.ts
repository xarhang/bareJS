import { describe, expect, it } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import tls from 'node:tls';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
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
  encodeGrpcMessage,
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
    expect(Object.getPrototypeOf(decoded.meta)).toBeNull();
    expect({ ...decoded.meta }).toEqual({ a: 1, b: -2 });

    // Leading UTF-8 BOM (U+FEFF) must be preserved, not stripped by TextDecoder
    const bomMsg = proto.message({ text: proto.string(1) });
    expect(bomMsg.decode(bomMsg.encode({ text: '\ufeffhello' })).text).toBe('\ufeffhello');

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

    // Prototype-safe null-prototype map preserves __proto__, constructor, prototype without polluting Object.prototype
    const mapMsg = proto.message({ m: proto.map(1, proto.string(1), proto.string(2)) });
    const entryCodec = proto.message({ k: proto.string(1), v: proto.string(2) });
    const e1 = entryCodec.encode({ k: '__proto__', v: 'evil' });
    const e2 = entryCodec.encode({ k: 'constructor', v: 'ok' });
    const encodedMap = new Uint8Array([
      (1 << 3) | 2, e1.byteLength, ...e1,
      (1 << 3) | 2, e2.byteLength, ...e2
    ]);
    const parsedMap = mapMsg.decode(encodedMap);
    expect(Object.getPrototypeOf(parsedMap.m)).toBeNull();
    expect(parsedMap.m['__proto__']).toBe('evil');
    expect(parsedMap.m['constructor']).toBe('ok');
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
    const idl = toProto([defineService('demo.Test', { Call: { request: A, response: B, handler: () => ({ e: 0 }) } })], 'demo');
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
        req.end(frameGrpcMessage(SumRequest.encode({ a: 2, b: 0 })));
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

  it('await app.listen() waits for the gRPC server, and rejects when its port is taken', async () => {
    const Msg = proto.message({ a: proto.int32(1) });
    const service = defineService('S', { M: { request: Msg, response: Msg, handler: (x: { a: number }) => x } });
    const make = (port: number) => {
      const app = new BareJS();
      const side = grpc({ port, services: [service] });
      app.use(side);
      app.get('/', () => 'up');
      return { app, side };
    };

    const good = make(0);
    const server: any = await good.app.listen(0, '127.0.0.1', false);
    expect(good.side.port).toBeGreaterThan(0);
    expect(server.then).toBeUndefined();
    expect(await (await fetch(`http://127.0.0.1:${server.port}/`)).text()).toBe('up');
    await good.app.stop(true);

    // Two callers, and a stop() before the start
    const twice = make(0);
    const started: any = twice.app.listen(0, '127.0.0.1', false);
    const [a, b] = await Promise.all([started, (async () => started)()]);
    expect(a).toBe(b);
    await twice.app.stop(true);
    const early = make(0);
    const waiting = (async () => early.app.listen(0, '127.0.0.1', false))();
    await early.app.stop(true);
    await waiting;

    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', r));
    const bad = make((blocker.address() as net.AddressInfo).port);
    await expect((async () => { await bad.app.listen(0, '127.0.0.1', false); })()).rejects.toThrow(/EADDRINUSE|in use/i);
    expect(bad.side.port).toBeUndefined();
    await new Promise((r) => blocker.close(r));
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

  it('encodes lone UTF-16 surrogates, CR/LF, and NUL safely in grpc-message (CWE-93 / CWE-113)', () => {
    const samples = ['\ud800', '\udfff', 'a\ud800b', 'line1\r\nline2', 'a\0b', 'x\x7fy', 'ສະບາຍດີ'];
    for (const s of samples) {
      const encoded = encodeGrpcMessage(s);
      expect(encoded).toMatch(/^[\x20-\x7e]*$/);
      expect(encoded).not.toContain('\r');
      expect(encoded).not.toContain('\n');
      expect(encoded).not.toContain('\0');
    }
    expect(encodeGrpcMessage('a\ud800b')).toBe('a%EF%BF%BDb');
  });

  it('encodes only "%" and what is not printable ASCII in grpc-message, so grpc-js shows it as written', () => {
    let ascii = '';
    for (let code = 0; code < 128; code++) {
      const char = String.fromCharCode(code);
      const plain = code > 0x20 && code <= 0x7e && char !== '%';
      expect(encodeGrpcMessage(char)).toBe(plain ? char : `%${code.toString(16).toUpperCase().padStart(2, '0')}`);
      ascii += char;
    }
    expect(encodeGrpcMessage(' a  b ')).toBe('%20a  b%20');
    for (const message of [ascii, ' ', ' a ', 'Method not found: /t.T/No', '%3A 100%', 'ไม่พบ: /a, "b" 😀😀']) {
      expect(decodeGrpcMessage(encodeGrpcMessage(message))).toBe(message);
      expect(decodeURI(encodeGrpcMessage(message))).toBe(message);
    }
  });

  it('sanitizes outgoing responseMetadata, trailers, and GrpcError.metadata against injection and reserved keys', async () => {
    const Echo = proto.message({ text: proto.string(1) }, 'MetaEcho');
    const hostile: Record<string, string | string[]> = {
      'x-safe': 'ok',
      'x-crlf': 'a\r\nx-injected: 1',
      'x-nul': 'a\0b',
      'x-nonascii': 'ລາວ',
      'x-bad-bin': 'not!base64',
      'x-good-bin': 'YWJj',
      'x-mixed': ['clean', 'bad\r\nval', 'also-clean'],
      'x-bad key': 'nope',
      ':status': '500',
      'content-type': 'text/html',
      'grpc-status': '0',
      '__proto__': 'evil',
      constructor: 'evil',
      prototype: 'evil'
    };

    const srv = createGrpcServer({ drainTimeoutMs: 50 }).service('sec.Meta', {
      Ok: {
        request: Echo,
        response: Echo,
        handler(req: { text: string }, ctx) {
          Object.assign(ctx.responseMetadata, hostile);
          Object.assign(ctx.trailers, hostile);
          return { text: req.text };
        }
      },
      Err: {
        request: Echo,
        response: Echo,
        handler() {
          throw new GrpcError(GrpcStatus.INVALID_ARGUMENT, 'bad\ud800\r\nmsg', hostile);
        }
      }
    });

    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      const ok = await sendGrpcCall(session, '/sec.Meta/Ok', [frameGrpcMessage(Echo.encode({ text: 'hi' }))]);
      expect(ok.status).toBe(GrpcStatus.OK);
      expect(ok.headers['content-type']).toBe('application/grpc');
      expect(ok.headers['x-safe']).toBe('ok');
      expect(ok.headers['x-good-bin']).toBe('YWJj');
      expect(ok.headers['x-crlf']).toBeUndefined();
      expect(ok.headers['x-injected']).toBeUndefined();
      expect(ok.headers['x-nul']).toBeUndefined();
      expect(ok.headers['x-nonascii']).toBeUndefined();
      expect(ok.headers['x-bad-bin']).toBeUndefined();
      const mixed = ok.headers['x-mixed'];
      expect(Array.isArray(mixed) ? mixed : String(mixed).split(', ')).toEqual(['clean', 'also-clean']);
      expect(({} as any).polluted).toBeUndefined();

      const err = await sendGrpcCall(session, '/sec.Meta/Err', [frameGrpcMessage(Echo.encode({ text: 'hi' }))]);
      expect(err.status).toBe(GrpcStatus.INVALID_ARGUMENT);
      expect(err.headers['content-type']).toBe('application/grpc');
      expect(err.headers['x-crlf']).toBeUndefined();
      expect(err.headers['x-bad-bin']).toBeUndefined();
      expect(err.headers['x-safe']).toBe('ok');
      expect(err.message).toContain('\uFFFD');
    } finally {
      session.close();
      await handle.stop(50);
    }
  });

  it('closes a TLS connection that is ready only after stop()', async () => {
    const Echo = proto.message({ text: proto.string(1) }, 'TlsLate');
    let calls = 0;
    const srv = createGrpcServer().service('sec.Tls', { Ping: { request: Echo, response: Echo, handler: () => { calls++; return { text: 'pong' }; } } });
    const handle = await srv.listen(0, { host: '127.0.0.1', tls: { key: TEST_KEY, cert: TEST_CERT } });
    const raw = net.connect(handle.port, '127.0.0.1');
    raw.on('error', () => {});
    await new Promise((r) => raw.once('connect', r));
    await new Promise((r) => setTimeout(r, 50));
    const stopped = handle.stop(500);
    const secure = tls.connect({ socket: raw, ca: TEST_CERT, servername: 'localhost', ALPNProtocols: ['h2'] });
    secure.on('error', () => {});
    const session = http2.connect('https://localhost', { createConnection: () => secure });
    session.on('error', () => {});
    try {
      const closed = new Promise((r) => session.once('close', () => r(true)));
      const call = session.request({ ':method': 'POST', ':path': '/sec.Tls/Ping', 'content-type': 'application/grpc' });
      call.on('error', () => {});
      call.end(frameGrpcMessage(Echo.encode({ text: 'a' })));
      expect(await Promise.race([closed, new Promise((r) => setTimeout(r, 1500, false))])).toBe(true);
      expect(calls).toBe(0);
    } finally {
      session.destroy();
      raw.destroy();
      await stopped;
    }
  });

  it('enforces TLSv1.2 minimum version on secure gRPC servers (CWE-326 / CWE-327)', async () => {
    const Echo = proto.message({ text: proto.string(1) }, 'TlsEcho');
    const srv = createGrpcServer({ drainTimeoutMs: 50 }).service('sec.Tls', {
      Ping: { request: Echo, response: Echo, handler: () => ({ text: 'pong' }) }
    });
    const handle = await srv.listen(0, {
      host: '127.0.0.1',
      tls: { key: TEST_KEY, cert: TEST_CERT }
    });

    // TLSv1.2+ succeeds
    const okSession = http2.connect(`https://127.0.0.1:${handle.port}`, {
      ca: TEST_CERT,
      servername: 'localhost',
      minVersion: 'TLSv1.2'
    });
    okSession.on('error', () => {});
    try {
      const ok = await sendGrpcCall(okSession, '/sec.Tls/Ping', [frameGrpcMessage(Echo.encode({ text: 'a' }))]);
      expect(ok.status).toBe(GrpcStatus.OK);
      expect(Echo.decode(ok.messages[0]!).text).toBe('pong');

      // TLSv1.1 must be rejected (either by server or OpenSSL refusing TLS 1.1 client handshake)
      const tls11Rejected = await new Promise<boolean>((resolveOk) => {
        let settled = false;
        const done = (v: boolean) => {
          if (settled) return;
          settled = true;
          resolveOk(v);
        };
        try {
          const old = http2.connect(`https://127.0.0.1:${handle.port}`, {
            ca: TEST_CERT,
            servername: 'localhost',
            maxVersion: 'TLSv1.1'
          });
          old.on('error', () => done(true));
          old.on('connect', () => {
            old.close();
            done(false);
          });
          setTimeout(() => {
            try { old.destroy(); } catch {}
            done(true);
          }, 1000).unref?.();
        } catch {
          done(true);
        }
      });
      expect(tls11Rejected).toBe(true);
    } finally {
      okSession.close();
      await handle.stop(50);
    }
  });

  it('isolates concurrent multi-user calls on a shared HTTP/2 session (CWE-200 / CWE-362)', async () => {
    const Echo = proto.message({ text: proto.string(1) }, 'IsoEcho');
    const svc = defineService('sec.Iso', {
      WhoAmI: {
        request: Echo,
        response: Echo,
        async handler(_req: any, ctx) {
          const rid = String(ctx.metadata['x-req-id'] ?? '');
          const delay = (Number(rid.slice(1)) % 4) * 5;
          await new Promise((r) => setTimeout(r, delay));
          ctx.responseMetadata['x-echo-id'] = rid;
          ctx.trailers['x-tr-id'] = rid;
          return { text: `${String((ctx.user as any)?.sub ?? '')}:${String(ctx.state.tag ?? '')}:${rid}` };
        }
      }
    });
    const app = new BareJS();
    app.use(bareAuth(SECRET));
    app.use((ctx, next) => {
      ctx.set('tag', ctx.req.headers.get('x-req-id') ?? '');
      return next();
    });
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [svc] });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const port = await waitForPort(plugin);
    const session = openSession(port);
    try {
      const count = 8;
      const tokens = await Promise.all(
        Array.from({ length: count }, (_, i) => createToken({ sub: `user-${i}` }, SECRET))
      );
      const responses = await Promise.all(
        Array.from({ length: count }, (_, i) =>
          sendGrpcCall(session, '/sec.Iso/WhoAmI', [frameGrpcMessage(Echo.encode({ text: `m${i}` }))], {
            authorization: `Bearer ${tokens[i]}`,
            'x-req-id': `r${i}`
          })
        )
      );
      for (let i = 0; i < count; i++) {
        const res = responses[i]!;
        expect(res.status).toBe(GrpcStatus.OK);
        expect(Echo.decode(res.messages[0]!).text).toBe(`user-${i}:r${i}:r${i}`);
        expect(res.headers['x-echo-id']).toBe(`r${i}`);
      }
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('prevents :path confusion and hostile :authority from bypassing auth or middleware guards (CWE-22 / CWE-178)', async () => {
    const Echo = proto.message({ text: proto.string(1) }, 'PathEcho');
    let echoCalls = 0;
    let adminCalls = 0;
    const svc = defineService('sec.Path', {
      Echo: { request: Echo, response: Echo, handler: () => { echoCalls++; return { text: 'ok' }; } },
      Admin: { request: Echo, response: Echo, handler: () => { adminCalls++; return { text: 'secret' }; } }
    });
    const app = new BareJS();
    app.use(bareAuth(SECRET));
    app.use((ctx, next) => {
      const pathname = new URL(ctx.req.url).pathname;
      if (pathname.endsWith('/Admin') || pathname.toLowerCase().includes('%41dmin')) {
        return new Response('forbidden', { status: 403 });
      }
      return next();
    });
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [svc] });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const port = await waitForPort(plugin);
    const token = await createToken({ sub: 'u1' }, SECRET);
    const session = openSession(port);
    try {
      const frame = frameGrpcMessage(Echo.encode({ text: 'x' }));
      for (const path of ['//sec.Path/Echo', '/sec.Path/../sec.Path/Echo', '/sec.Path/%45cho', '/sec.Path/Echo?x=1', '/sec.Path\\Echo']) {
        const unauth = await sendGrpcCall(session, path, [frame]);
        expect(unauth.status).not.toBe(GrpcStatus.OK);
        expect(echoCalls).toBe(0);
      }
      for (const path of ['/sec.Path/Admin', '/sec.Path/../sec.Path/Admin', '/sec.Path/%41dmin']) {
        const denied = await sendGrpcCall(session, path, [frame], { authorization: `Bearer ${token}` });
        expect(denied.status).not.toBe(GrpcStatus.OK);
        expect(adminCalls).toBe(0);
      }
      for (const authHost of ['evil.com/admin?', 'user@127.0.0.1', 'bad host', '127.0.0.1:99999']) {
        try {
          const r = await sendGrpcCall(session, '/sec.Path/Echo', [frame], {
            ':authority': authHost,
            authorization: `Bearer ${token}`
          });
          expect(r.status).toBe(GrpcStatus.OK);
        } catch {
          // Client HTTP/2 library may itself refuse malformed :authority
        }
      }
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('redacts non-Error throws, middleware throws, and mid-stream generator throws (CWE-209 / CWE-755)', async () => {
    const LEAK = 'TOP_SECRET_STACK_OR_TOKEN_XYZ';
    const Echo = proto.message({ text: proto.string(1) }, 'ErrEcho');
    const svc = defineService('sec.Err', {
      Str: { request: Echo, response: Echo, handler: () => { throw LEAK; } },
      Nil: { request: Echo, response: Echo, handler: () => { throw null; } },
      Obj: { request: Echo, response: Echo, handler: () => { throw { message: LEAK }; } },
      Agg: { request: Echo, response: Echo, handler: () => { throw new AggregateError([new Error(LEAK)], LEAK); } },
      Cause: { request: Echo, response: Echo, handler: () => { throw new Error('outer', { cause: new Error(LEAK) }); } },
      Mw: { request: Echo, response: Echo, handler: () => ({ text: 'ok' }) },
      Stream: {
        kind: 'server-stream',
        request: Echo,
        response: Echo,
        async *handler() {
          yield { text: 'first' };
          throw new Error(LEAK);
        }
      }
    });
    const app = new BareJS();
    app.use((ctx, next) => {
      if (new URL(ctx.req.url).pathname.endsWith('/Mw')) throw new Error(LEAK);
      return next();
    });
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [svc] });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const port = await waitForPort(plugin);
    const session = openSession(port);
    try {
      const frame = frameGrpcMessage(Echo.encode({ text: 'go' }));
      for (const m of ['Str', 'Nil', 'Obj', 'Agg', 'Cause', 'Mw', 'Stream']) {
        const res = await sendGrpcCall(session, `/sec.Err/${m}`, [frame]);
        expect(res.status).toBe(GrpcStatus.INTERNAL);
        expect(res.message).toBe('Internal error');
        expect(res.message).not.toContain(LEAK);
      }
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('ignores spoofed x-forwarded-for for rateLimit and ctx.peerIp when trustProxy is false (CWE-348)', async () => {
    const Echo = proto.message({ text: proto.string(1) }, 'XffEcho');
    const seenIps: string[] = [];
    const svc = defineService('sec.Xff', {
      Ping: {
        request: Echo,
        response: Echo,
        handler(_req: any, ctx) {
          seenIps.push(ctx.peerIp);
          return { text: ctx.peerIp };
        }
      }
    });
    const app = new BareJS();
    app.use(rateLimit({ max: 2, windowMs: 60_000 }));
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [svc] });
    app.use(plugin);
    app.listen(0, '127.0.0.1', false);
    const port = await waitForPort(plugin);
    const session = openSession(port);
    try {
      const frame = frameGrpcMessage(Echo.encode({ text: 'p' }));
      const r1 = await sendGrpcCall(session, '/sec.Xff/Ping', [frame], { 'x-forwarded-for': '203.0.113.1' });
      const r2 = await sendGrpcCall(session, '/sec.Xff/Ping', [frame], { 'x-forwarded-for': '203.0.113.2' });
      const r3 = await sendGrpcCall(session, '/sec.Xff/Ping', [frame], { 'x-forwarded-for': '203.0.113.3' });
      expect(r1.status).toBe(GrpcStatus.OK);
      expect(r2.status).toBe(GrpcStatus.OK);
      expect(r3.status).toBe(GrpcStatus.RESOURCE_EXHAUSTED);
      expect(seenIps.every((ip) => /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip))).toBe(true);
    } finally {
      session.close();
      await app.stop(true);
    }
  });

  it('rejects invalid gRPC service and method names containing path-confusion characters', () => {
    const M = proto.message({ a: proto.int32(1) });
    const def = { request: M, response: M, handler: (x: any) => x };
    const srv = createGrpcServer();
    expect(() => srv.service('bad/name', { M: def })).toThrow(TypeError);
    expect(() => srv.service('bad..name', { M: def })).toThrow(TypeError);
    expect(() => srv.service('bad?name', { M: def })).toThrow(TypeError);
    expect(() => srv.service('good.Svc', { 'bad/method': def })).toThrow(TypeError);
    expect(() => srv.service('good.Svc', { 'bad?method': def })).toThrow(TypeError);
    expect(() => srv.service('good.Svc', { 'bad%45': def })).toThrow(TypeError);
  });

  it('returns INTERNAL (never hangs) when unary or client-stream response fails to encode', async () => {
    const BadReply = proto.message({ big: proto.int64(1) }, 'BadReply');
    const srv = createGrpcServer({ drainTimeoutMs: 50 }).service('sec.EncFail', {
      Unary: {
        request: SumRequest,
        response: BadReply,
        handler: () => ({ big: 1.5 as any })
      },
      ClientStream: {
        kind: 'client-stream',
        request: SumRequest,
        response: BadReply,
        async handler(stream: AsyncIterable<any>) {
          for await (const _ of stream) {}
          return { big: 1.5 as any };
        }
      },
      ServerStream: {
        kind: 'server-stream',
        request: SumRequest,
        response: BadReply,
        async *handler() {
          yield { big: 1.5 as any };
        }
      }
    });
    const origErr = console.error;
    console.error = () => {};
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      const frame = frameGrpcMessage(SumRequest.encode({ a: 1, b: 2 }));
      for (const path of ['/sec.EncFail/Unary', '/sec.EncFail/ClientStream', '/sec.EncFail/ServerStream']) {
        const res = await sendGrpcCall(session, path, [frame], { 'grpc-timeout': '2S' });
        expect(res.status).toBe(GrpcStatus.INTERNAL);
        expect(res.message).toBe('Internal error');
      }
      const resNoTimeout = await sendGrpcCall(session, '/sec.EncFail/Unary', [frame]);
      expect(resNoTimeout.status).toBe(GrpcStatus.INTERNAL);
      expect(resNoTimeout.message).toBe('Internal error');
    } finally {
      console.error = origErr;
      session.close();
      await handle.stop(50);
    }
  });

  it('decodes large messages split into 64-byte chunks and raw HTTP/2 DATA frames in linear time', async () => {
    // 1. Unit benchmark: 4 MiB in 64-byte chunks (65,536 chunks)
    const size4m = 4 * 1024 * 1024;
    const bigPayload = new Uint8Array(size4m);
    for (let i = 0; i < size4m; i += 4096) bigPayload[i] = (i >> 12) & 0xff;
    const framed4m = frameGrpcMessage(bigPayload);
    let got: Uint8Array | undefined;
    const dec = createGrpcFrameDecoder(size4m, (p) => { got = p; });
    const t0 = performance.now();
    for (let off = 0; off < framed4m.byteLength; off += 64) {
      dec.push(framed4m.subarray(off, Math.min(off + 64, framed4m.byteLength)));
    }
    const unitMs = performance.now() - t0;
    expect(got).toBeDefined();
    expect(got!.byteLength).toBe(size4m);
    expect(got![4096]).toBe(1);
    expect(unitMs).toBeLessThan(1000);

    // 2. Raw TCP HTTP/2 test: send 256 KB message as 64-byte raw DATA frames
    const LenReply = proto.message({ len: proto.int32(1) }, 'LenReply');
    const srv = createGrpcServer({ maxMessageBytes: 4 * 1024 * 1024, drainTimeoutMs: 50 }).service('sec.SmallFrames', {
      Upload: {
        request: ChunkMsg,
        response: LenReply,
        handler: (req: { data: Uint8Array }) => ({ len: req.data.byteLength })
      },
      Ping: {
        request: SumRequest,
        response: LenReply,
        handler: () => ({ len: 1 })
      }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const probeSession = openSession(handle.port);
    try {
      const h2Frame = (type: number, flags: number, streamId: number, payload: Buffer): Buffer => {
        const hdr = Buffer.alloc(9);
        hdr.writeUIntBE(payload.byteLength, 0, 3);
        hdr[3] = type;
        hdr[4] = flags;
        hdr.writeUInt32BE(streamId & 0x7fffffff, 5);
        return Buffer.concat([hdr, payload]);
      };
      const encLit = (name: string, value: string): Buffer => {
        const nb = Buffer.from(name, 'ascii');
        const vb = Buffer.from(value, 'ascii');
        return Buffer.concat([Buffer.from([0x00, nb.byteLength]), nb, Buffer.from([vb.byteLength]), vb]);
      };

      const rawResult = await new Promise<{ len: number; elapsedMs: number }>((resolveOk, reject) => {
        const start = performance.now();
        const sock = net.connect(handle.port, '127.0.0.1');
        let inBuf = Buffer.alloc(0);
        let connWin = 65_535;
        let streamWin = 65_535;
        const msg = Buffer.from(frameGrpcMessage(ChunkMsg.encode({ data: new Uint8Array(256 * 1024).fill(0x5a) })));
        let sendOff = 0;
        let sentHeaders = false;
        let done = false;
        let streamEnded = false;
        const resData: Buffer[] = [];
        const timer = setTimeout(() => {
          if (!done) {
            done = true;
            sock.destroy();
            reject(new Error('raw HTTP/2 small-DATA-frame test timed out'));
          }
        }, 5000);

        const finish = (len: number) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          sock.destroy();
          resolveOk({ len, elapsedMs: performance.now() - start });
        };

        const pump = () => {
          if (!sentHeaders || done) return;
          while (sendOff < msg.byteLength) {
            const chunkSize = Math.min(64, msg.byteLength - sendOff);
            if (connWin < chunkSize || streamWin < chunkSize) return;
            connWin -= chunkSize;
            streamWin -= chunkSize;
            const isLast = sendOff + chunkSize >= msg.byteLength;
            sock.write(h2Frame(0x00, isLast ? 0x01 : 0x00, 1, msg.subarray(sendOff, sendOff + chunkSize)));
            sendOff += chunkSize;
            if (isLast) streamEnded = true;
          }
        };

        sock.on('error', (err) => { if (!done) { clearTimeout(timer); done = true; reject(err); } });
        sock.on('connect', () => {
          sock.write(Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii'));
          sock.write(h2Frame(0x04, 0x00, 0, Buffer.alloc(0)));
          const hdrBlock = Buffer.concat([
            encLit(':method', 'POST'),
            encLit(':scheme', 'http'),
            encLit(':path', '/sec.SmallFrames/Upload'),
            encLit(':authority', '127.0.0.1'),
            encLit('content-type', 'application/grpc'),
            encLit('te', 'trailers')
          ]);
          sock.write(h2Frame(0x01, 0x04, 1, hdrBlock));
          sentHeaders = true;
          pump();
        });
        sock.on('data', (chunk: Buffer) => {
          inBuf = Buffer.concat([inBuf, chunk]);
          while (inBuf.byteLength >= 9) {
            const len = inBuf.readUIntBE(0, 3);
            if (inBuf.byteLength < 9 + len) break;
            const type = inBuf[3]!;
            const flags = inBuf[4]!;
            const sid = inBuf.readUInt32BE(5) & 0x7fffffff;
            const payload = inBuf.subarray(9, 9 + len);
            inBuf = inBuf.subarray(9 + len);
            if (type === 0x04 && (flags & 0x01) === 0) {
              sock.write(h2Frame(0x04, 0x01, 0, Buffer.alloc(0)));
            } else if (type === 0x08 && payload.byteLength === 4) {
              const inc = payload.readUInt32BE(0) & 0x7fffffff;
              if (sid === 0) connWin += inc;
              else if (sid === 1) streamWin += inc;
              pump();
            } else if (type === 0x00 && sid === 1) {
              if (payload.byteLength > 0) resData.push(Buffer.from(payload));
              if ((flags & 0x01) !== 0) {
                const combined = Buffer.concat(resData);
                const msgLen = combined.readUInt32BE(1);
                finish(LenReply.decode(combined.subarray(5, 5 + msgLen)).len);
              }
            } else if (type === 0x01 && sid === 1 && streamEnded && (flags & 0x01) !== 0) {
              const combined = Buffer.concat(resData);
              if (combined.byteLength >= 5) {
                const msgLen = combined.readUInt32BE(1);
                finish(LenReply.decode(combined.subarray(5, 5 + msgLen)).len);
              } else {
                finish(-1);
              }
            }
          }
        });
      });

      expect(rawResult.len).toBe(256 * 1024);
      expect(rawResult.elapsedMs).toBeLessThan(3000);

      const pingStart = performance.now();
      const ping = await sendGrpcCall(probeSession, '/sec.SmallFrames/Ping', [
        frameGrpcMessage(SumRequest.encode({ a: 1, b: 1 }))
      ]);
      expect(ping.status).toBe(GrpcStatus.OK);
      expect(performance.now() - pingStart).toBeLessThan(200);
    } finally {
      probeSession.close();
      await handle.stop(50);
    }
  });

  it('supports deadlines longer than 24.8 days (2^31-1 ms) for grpc-timeout and defaultTimeoutMs', async () => {
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const srv = createGrpcServer({ defaultTimeoutMs: thirtyDaysMs, drainTimeoutMs: 50 }).service('sec.LongTimeout', {
      Add: {
        request: SumRequest,
        response: SumReply,
        handler: (req: { a: number; b: number }) => ({ result: req.a + req.b, user: '' })
      }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      const frame = frameGrpcMessage(SumRequest.encode({ a: 3, b: 4 }));
      const rDefault = await sendGrpcCall(session, '/sec.LongTimeout/Add', [frame]);
      expect(rDefault.status).toBe(GrpcStatus.OK);
      expect(SumReply.decode(rDefault.messages[0]!).result).toBe(7);

      const rHeader = await sendGrpcCall(session, '/sec.LongTimeout/Add', [frame], {
        'grpc-timeout': '2592000S'
      });
      expect(rHeader.status).toBe(GrpcStatus.OK);
      expect(SumReply.decode(rHeader.messages[0]!).result).toBe(7);
    } finally {
      session.close();
      await handle.stop(50);
    }
  });

  it('finishes cancelled calls cleanly during async interceptors so stop() does not stall', async () => {
    let handlerCalls = 0;
    const srv = createGrpcServer({ drainTimeoutMs: 5000 })
      .use(async (_ctx, next) => {
        await new Promise((r) => setTimeout(r, 30));
        await next();
      })
      .service('sec.CancelMw', {
        Unary: {
          request: SumRequest,
          response: SumReply,
          handler: () => { handlerCalls++; return { result: 1, user: '' }; }
        },
        ClientStream: {
          kind: 'client-stream',
          request: SumRequest,
          response: SumReply,
          async handler(stream: AsyncIterable<any>) {
            handlerCalls++;
            for await (const _ of stream) {}
            return { result: 1, user: '' };
          }
        }
      });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      const streams: http2.ClientHttp2Stream[] = [];
      for (let i = 0; i < 20; i++) {
        const s = session.request({
          ':method': 'POST',
          ':path': i % 2 === 0 ? '/sec.CancelMw/Unary' : '/sec.CancelMw/ClientStream',
          'content-type': 'application/grpc',
          te: 'trailers'
        });
        s.on('error', () => {});
        streams.push(s);
      }
      await new Promise((r) => setTimeout(r, 5));
      for (const s of streams) {
        try { s.close(http2.constants.NGHTTP2_CANCEL); } catch {}
      }
      await new Promise((r) => setTimeout(r, 60));
      const t0 = performance.now();
      await handle.stop(5000);
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(1000);
      expect(handlerCalls).toBe(0);
    } finally {
      session.close();
    }
  });

  it('logs unhandled non-GrpcError exceptions server-side while keeping GrpcError quiet', async () => {
    const logged: unknown[][] = [];
    const origErr = console.error;
    console.error = (...args: unknown[]) => { logged.push(args); };
    const srv = createGrpcServer({ drainTimeoutMs: 50 }).service('sec.Log', {
      Bug: {
        request: SumRequest,
        response: SumReply,
        handler: () => { throw new Error('my bug'); }
      },
      Expected: {
        request: SumRequest,
        response: SumReply,
        handler: () => { throw new GrpcError(GrpcStatus.NOT_FOUND, 'missing item'); }
      }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      const frame = frameGrpcMessage(SumRequest.encode({ a: 1, b: 1 }));
      const r1 = await sendGrpcCall(session, '/sec.Log/Bug', [frame]);
      expect(r1.status).toBe(GrpcStatus.INTERNAL);
      expect(r1.message).toBe('Internal error');
      expect(logged.length).toBe(1);
      expect(String(logged[0]![1])).toContain('my bug');

      const r2 = await sendGrpcCall(session, '/sec.Log/Expected', [frame]);
      expect(r2.status).toBe(GrpcStatus.NOT_FOUND);
      expect(r2.message).toBe('missing item');
      expect(logged.length).toBe(1);
    } finally {
      console.error = origErr;
      session.close();
      await handle.stop(50);
    }
  });

  it('validates proto.enum first value is 0 and emits protoc-valid toProto() output', () => {
    expect(() => proto.enum(1, { ONE: 1, TWO: 2 })).toThrow(RangeError);
    expect(() => proto.enum(1, {})).toThrow(RangeError);

    const EnumA = { UNKNOWN: 0, ALPHA: 1 } as const;
    const EnumB = { UNKNOWN: 0, BETA: 1 } as const;
    const MsgA = proto.message({ e: proto.enum(1, EnumA) }, 'MsgA');
    const MsgB = proto.message({ e: proto.enum(1, EnumB) }, 'MsgB');
    const idl = toProto([
      defineService('calc.Calculator', {
        Call: { request: MsgA, response: MsgB, handler: () => ({ e: 0 }) }
      })
    ]);
    expect(idl).toContain('package calc;');
    expect(idl).toContain('service Calculator {');
    expect(idl).toContain('UNKNOWN = 0;');
    expect(idl).toContain('ENUM_1_2_UNKNOWN = 0;');

    const hasProtoc = spawnSync('protoc', ['--version'], { encoding: 'utf8' }).status === 0;
    if (hasProtoc) {
      const dir = mkdtempSync(join(tmpdir(), 'barejs-proto-'));
      try {
        const protoPath = join(dir, 'calc.proto');
        const descPath = join(dir, 'calc.desc');
        writeFileSync(protoPath, idl);
        const res = spawnSync('protoc', [`-I${dir}`, `--descriptor_set_out=${descPath}`, protoPath], { encoding: 'utf8' });
        expect(res.status).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('merges split submessages and preserves map key "constructor" matching protoc', () => {
    const Sub = proto.message({ a: proto.int32(1), b: proto.int32(2) }, 'Sub');
    const Wrapper = proto.message({
      sub: proto.nested(1, Sub),
      labels: proto.map(2, proto.string(1), proto.string(2))
    }, 'Wrapper');

    const labels2 = Object.create(null) as Record<string, string>;
    labels2.prototype = 'p-val';
    labels2['__proto__'] = 'pp-val';
    const part1 = Wrapper.encode({ sub: { a: 5, b: 0 }, labels: { constructor: 'c-val' } });
    const part2 = Wrapper.encode({ sub: { a: 0, b: 7 }, labels: labels2 });
    const mergedBytes = new Uint8Array(part1.byteLength + part2.byteLength);
    mergedBytes.set(part1, 0);
    mergedBytes.set(part2, part1.byteLength);

    const decoded = Wrapper.decode(mergedBytes);
    expect(decoded.sub).toEqual({ a: 5, b: 7 });
    expect(Object.getPrototypeOf(decoded.labels)).toBeNull();
    expect(decoded.labels['constructor']).toBe('c-val');
    expect(decoded.labels['prototype']).toBe('p-val');
    expect(decoded.labels['__proto__']).toBe('pp-val');
    expect(({} as any).polluted).toBeUndefined();

    const hasProtoc = spawnSync('protoc', ['--version'], { encoding: 'utf8' }).status === 0;
    if (hasProtoc) {
      const dir = mkdtempSync(join(tmpdir(), 'barejs-parity-'));
      try {
        const protoPath = join(dir, 'w.proto');
        writeFileSync(
          protoPath,
          'syntax = "proto3";\npackage p;\nmessage Sub { int32 a = 1; int32 b = 2; }\nmessage Wrapper { Sub sub = 1; map<string, string> labels = 2; }\n'
        );
        const out = spawnSync('protoc', [`-I${dir}`, '--decode=p.Wrapper', protoPath], { input: mergedBytes });
        expect(out.status).toBe(0);
        const text = out.stdout.toString('utf8');
        expect(text).toContain('a: 5');
        expect(text).toContain('b: 7');
        expect(text).toContain('key: "constructor"');
        expect(text).toContain('value: "c-val"');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('rejects mismatched toProto() packages, deduplicates shared enum objects, and matches live server paths', async () => {
    const M = proto.message({ a: proto.int32(1) }, 'PReq');
    const mkSvc = (name: string) => defineService(name, { Add: { request: M, response: M, handler: (x: any) => x } });

    // Multi-package & mismatched packageName must throw clear errors instead of silently renaming services
    expect(() => toProto([mkSvc('calc.Calculator'), mkSvc('user.Users')])).toThrow(/one package/i);
    expect(() => toProto([mkSvc('calc.Calculator'), mkSvc('Echo')])).toThrow(/one package/i);
    expect(() => toProto([mkSvc('Echo')], 'interop')).toThrow(/mismatch/i);
    expect(() => toProto([mkSvc('calc.Calculator')], 'other')).toThrow(/mismatch/i);

    // Same enum object reused across multiple fields & messages must be emitted once
    const Shared = { UNKNOWN: 0, OK: 1 } as const;
    const Msg1 = proto.message({ e1: proto.enum(1, Shared), e2: proto.enum(2, Shared) }, 'EnumMsg1');
    const Msg2 = proto.message({ e3: proto.enum(1, Shared) }, 'EnumMsg2');
    const sharedIdl = toProto([
      defineService('calc.Calculator', {
        Check: { request: Msg1, response: Msg2, handler: (x: any) => ({ e3: x.e1 }) }
      })
    ]);
    expect(sharedIdl.match(/^enum /gm)?.length).toBe(1);
    expect(sharedIdl).not.toContain('Enum_2');
    expect(sharedIdl).not.toContain('ENUM_2_OK');

    const hasProtoc = spawnSync('protoc', ['--version'], { encoding: 'utf8' }).status === 0;
    if (hasProtoc) {
      const dir = mkdtempSync(join(tmpdir(), 'barejs-shared-enum-'));
      try {
        const pf = join(dir, 'shared.proto');
        const df = join(dir, 'shared.desc');
        writeFileSync(pf, sharedIdl);
        expect(spawnSync('protoc', [`-I${dir}`, `--descriptor_set_out=${df}`, pf], { encoding: 'utf8' }).status).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    // Parse exact gRPC path from server.toProto() and invoke live servers (packaged & unpackaged)
    const parseFirstPath = (idl: string): string => {
      const pkg = /^package\s+([^;\s]+);/m.exec(idl)?.[1];
      const svc = /^service\s+([^\s{]+)\s*\{/m.exec(idl)?.[1];
      const rpc = /^\s*rpc\s+([^\s(]+)\s*\(/m.exec(idl)?.[1];
      expect(svc).toBeDefined();
      expect(rpc).toBeDefined();
      return `/${pkg ? `${pkg}.` : ''}${svc}/${rpc}`;
    };

    const sPkg = createGrpcServer({ drainTimeoutMs: 50 }).service('calc.Calculator', {
      Add: { request: M, response: M, handler: (x: any) => ({ a: x.a + 1 }) }
    });
    const sPlain = createGrpcServer({ drainTimeoutMs: 50 }).service('Echo', {
      Ping: { request: M, response: M, handler: (x: any) => ({ a: x.a + 2 }) }
    });
    const hPkg = await sPkg.listen(0, { host: '127.0.0.1' });
    const hPlain = await sPlain.listen(0, { host: '127.0.0.1' });
    const cPkg = openSession(hPkg.port);
    const cPlain = openSession(hPlain.port);
    try {
      const p1 = parseFirstPath(sPkg.toProto());
      expect(p1).toBe('/calc.Calculator/Add');
      const r1 = await sendGrpcCall(cPkg, p1, [frameGrpcMessage(M.encode({ a: 10 }))]);
      expect(r1.status).toBe(GrpcStatus.OK);
      expect(M.decode(r1.messages[0]!).a).toBe(11);

      const p2 = parseFirstPath(sPlain.toProto());
      expect(p2).toBe('/Echo/Ping');
      const r2 = await sendGrpcCall(cPlain, p2, [frameGrpcMessage(M.encode({ a: 10 }))]);
      expect(r2.status).toBe(GrpcStatus.OK);
      expect(M.decode(r2.messages[0]!).a).toBe(12);
    } finally {
      cPkg.close();
      cPlain.close();
      await Promise.all([hPkg.stop(50), hPlain.stop(50)]);
    }
  });

  it('bounds memory and CPU for 1-byte chunks (3.94 MiB incomplete frame and raw HTTP/2 1-byte DATA frames)', async () => {
    const gc = () => {
      try { (globalThis as any).Bun?.gc?.(true); } catch {}
      try { (globalThis as any).gc?.(); } catch {}
    };

    // 1. Header-only claim of 4 MiB must NOT preallocate 4 MiB
    gc();
    const hdrBase = process.memoryUsage().arrayBuffers;
    const hdrDec = createGrpcFrameDecoder(DEFAULT_MAX_MESSAGE_BYTES, () => {});
    hdrDec.push(new Uint8Array([0, 0x00, 0x40, 0x00, 0x00]));
    gc();
    expect(process.memoryUsage().arrayBuffers - hdrBase).toBeLessThan(2 * 1024 * 1024);
    expect(hdrDec.hasIncomplete()).toBe(true);
    hdrDec.reset();

    // 2. 3.94 MiB message pushed 1 byte at a time (stopping 1 byte short to keep entire frame buffered)
    const size = 4_131_384; // ~3.94 MiB
    const src = new Uint8Array(size);
    src[0] = 0x11;
    src[size - 1] = 0x7f;
    const framed = frameGrpcMessage(src);
    let decoded: Uint8Array | undefined;
    gc();
    const memBefore = process.memoryUsage();
    const dec = createGrpcFrameDecoder(DEFAULT_MAX_MESSAGE_BYTES, (p) => { decoded = p; });
    const t0 = performance.now();
    for (let i = 0; i < framed.byteLength - 1; i++) {
      dec.push(new Uint8Array([framed[i]!]));
    }
    const pushMs = performance.now() - t0;
    gc();
    const memAfter = process.memoryUsage();
    const heapDelta = memAfter.heapUsed - memBefore.heapUsed;
    const bufDelta = memAfter.arrayBuffers - memBefore.arrayBuffers;
    expect(dec.hasIncomplete()).toBe(true);
    expect(decoded).toBeUndefined();
    expect(pushMs).toBeLessThan(2000);
    expect(heapDelta).toBeLessThan(64 * 1024 * 1024);
    expect(bufDelta).toBeLessThan(32 * 1024 * 1024);

    // Final byte completes the frame accurately
    dec.push(new Uint8Array([framed[framed.byteLength - 1]!]));
    expect(dec.hasIncomplete()).toBe(false);
    expect(decoded?.byteLength).toBe(size);
    expect(decoded?.[0]).toBe(0x11);
    expect(decoded?.[size - 1]).toBe(0x7f);

    // 3. Live raw TCP HTTP/2 sending 16 KB message as 1-byte raw DATA frames
    const LenReply = proto.message({ len: proto.int32(1) }, 'OneByteLen');
    const srv = createGrpcServer({ maxMessageBytes: 1024 * 1024, drainTimeoutMs: 50 }).service('sec.OneByte', {
      Upload: {
        request: ChunkMsg,
        response: LenReply,
        handler: (req: { data: Uint8Array }) => ({ len: req.data.byteLength })
      }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    try {
      const h2Frame = (type: number, flags: number, streamId: number, payload: Buffer): Buffer => {
        const hdr = Buffer.alloc(9);
        hdr.writeUIntBE(payload.byteLength, 0, 3);
        hdr[3] = type;
        hdr[4] = flags;
        hdr.writeUInt32BE(streamId & 0x7fffffff, 5);
        return Buffer.concat([hdr, payload]);
      };
      const encLit = (name: string, value: string): Buffer => {
        const nb = Buffer.from(name, 'ascii');
        const vb = Buffer.from(value, 'ascii');
        return Buffer.concat([Buffer.from([0x00, nb.byteLength]), nb, Buffer.from([vb.byteLength]), vb]);
      };
      const msg = Buffer.from(frameGrpcMessage(ChunkMsg.encode({ data: new Uint8Array(16 * 1024).fill(0x33) })));
      const gotLen = await new Promise<number>((resolveOk, reject) => {
        const sock = net.connect(handle.port, '127.0.0.1');
        let inBuf = Buffer.alloc(0);
        let connWin = 65_535;
        let streamWin = 65_535;
        let off = 0;
        let sentHeaders = false;
        let streamEnded = false;
        let done = false;
        const resData: Buffer[] = [];
        const timer = setTimeout(() => {
          if (!done) { done = true; sock.destroy(); reject(new Error('raw HTTP/2 1-byte DATA test timed out')); }
        }, 5000);
        const finish = (v: number) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          sock.destroy();
          resolveOk(v);
        };
        const pump = () => {
          if (!sentHeaders || done) return;
          const batch: Buffer[] = [];
          while (off < msg.byteLength && connWin > 0 && streamWin > 0) {
            connWin--;
            streamWin--;
            const isLast = off + 1 >= msg.byteLength;
            batch.push(h2Frame(0x00, isLast ? 0x01 : 0x00, 1, msg.subarray(off, off + 1)));
            off++;
            if (isLast) streamEnded = true;
            if (batch.length >= 256) {
              sock.write(Buffer.concat(batch));
              batch.length = 0;
            }
          }
          if (batch.length > 0) sock.write(Buffer.concat(batch));
        };
        sock.on('error', (err) => { if (!done) { clearTimeout(timer); done = true; reject(err); } });
        sock.on('connect', () => {
          sock.write(Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii'));
          sock.write(h2Frame(0x04, 0x00, 0, Buffer.alloc(0)));
          sock.write(h2Frame(0x01, 0x04, 1, Buffer.concat([
            encLit(':method', 'POST'),
            encLit(':scheme', 'http'),
            encLit(':path', '/sec.OneByte/Upload'),
            encLit(':authority', '127.0.0.1'),
            encLit('content-type', 'application/grpc'),
            encLit('te', 'trailers')
          ])));
          sentHeaders = true;
          pump();
        });
        sock.on('data', (chunk: Buffer) => {
          inBuf = Buffer.concat([inBuf, chunk]);
          while (inBuf.byteLength >= 9) {
            const len = inBuf.readUIntBE(0, 3);
            if (inBuf.byteLength < 9 + len) break;
            const type = inBuf[3]!;
            const flags = inBuf[4]!;
            const sid = inBuf.readUInt32BE(5) & 0x7fffffff;
            const payload = inBuf.subarray(9, 9 + len);
            inBuf = inBuf.subarray(9 + len);
            if (type === 0x04 && (flags & 0x01) === 0) {
              sock.write(h2Frame(0x04, 0x01, 0, Buffer.alloc(0)));
            } else if (type === 0x08 && payload.byteLength === 4) {
              const inc = payload.readUInt32BE(0) & 0x7fffffff;
              if (sid === 0) connWin += inc;
              else if (sid === 1) streamWin += inc;
              pump();
            } else if (type === 0x00 && sid === 1) {
              if (payload.byteLength > 0) resData.push(Buffer.from(payload));
              if ((flags & 0x01) !== 0) {
                const combined = Buffer.concat(resData);
                finish(LenReply.decode(combined.subarray(5, 5 + combined.readUInt32BE(1))).len);
              }
            } else if (type === 0x01 && sid === 1 && streamEnded && (flags & 0x01) !== 0) {
              const combined = Buffer.concat(resData);
              finish(combined.byteLength >= 5 ? LenReply.decode(combined.subarray(5, 5 + combined.readUInt32BE(1))).len : -1);
            }
          }
        });
      });
      expect(gotLen).toBe(16 * 1024);
    } finally {
      await handle.stop(50);
    }
  });

  it('survives GOAWAY(errorCode=2) on every early-rejected HTTP/2 stream without crashing', async () => {
    const h2Frame = (type: number, flags: number, streamId: number, payload: Buffer): Buffer => {
      const hdr = Buffer.alloc(9);
      hdr.writeUIntBE(payload.byteLength, 0, 3);
      hdr[3] = type;
      hdr[4] = flags;
      hdr.writeUInt32BE(streamId & 0x7fffffff, 5);
      return Buffer.concat([hdr, payload]);
    };
    const encHpackInt = (n: number): Buffer => {
      if (n < 127) return Buffer.from([n]);
      const out = [127];
      let rem = n - 127;
      while (rem >= 128) {
        out.push((rem & 0x7f) | 0x80);
        rem >>>= 7;
      }
      out.push(rem);
      return Buffer.from(out);
    };
    const encLit = (name: string, value: string): Buffer => {
      const nb = Buffer.from(name, 'ascii');
      const vb = Buffer.from(value, 'ascii');
      return Buffer.concat([Buffer.from([0x00]), encHpackInt(nb.byteLength), nb, encHpackInt(vb.byteLength), vb]);
    };
    const sendHeadersAndGoaway = (port: number, pairs: Array<[string, string]>): Promise<void> =>
      new Promise((resolveOk) => {
        let settled = false;
        const sock = net.connect(port, '127.0.0.1');
        const done = () => {
          if (settled) return;
          settled = true;
          sock.destroy();
          resolveOk();
        };
        sock.on('error', done);
        sock.on('close', done);
        sock.on('connect', () => {
          const goaway = Buffer.alloc(8);
          goaway.writeUInt32BE(0, 0); // lastStreamId = 0
          goaway.writeUInt32BE(2, 4); // INTERNAL_ERROR (2)
          sock.write(Buffer.concat([
            Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii'),
            h2Frame(0x04, 0x00, 0, Buffer.alloc(0)),
            h2Frame(0x01, 0x04, 1, Buffer.concat(pairs.map(([k, v]) => encLit(k, v)))),
            h2Frame(0x07, 0x00, 0, goaway)
          ]));
          setTimeout(done, 30);
        });
      });

    const M = proto.message({ text: proto.string(1) }, 'GoawayEcho');
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => { uncaught.push(err); };
    process.on('uncaughtException', onUncaught);

    const srv = createGrpcServer({ maxHeaderListBytes: 512, drainTimeoutMs: 50 }).service('sec.Goaway', {
      Echo: { request: M, response: M, handler: (x: any) => x }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    const session = openSession(handle.port);
    try {
      // 1. Missing method (/x)
      await sendHeadersAndGoaway(handle.port, [
        [':method', 'POST'], [':scheme', 'http'], [':path', '/x'],
        [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
      ]);
      // 2. Non-POST method (GET)
      await sendHeadersAndGoaway(handle.port, [
        [':method', 'GET'], [':scheme', 'http'], [':path', '/sec.Goaway/Echo'],
        [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
      ]);
      // 3. Invalid content-type
      await sendHeadersAndGoaway(handle.port, [
        [':method', 'POST'], [':scheme', 'http'], [':path', '/sec.Goaway/Echo'],
        [':authority', '127.0.0.1'], ['content-type', 'application/json']
      ]);
      // 4. Oversized headers
      await sendHeadersAndGoaway(handle.port, [
        [':method', 'POST'], [':scheme', 'http'], [':path', '/sec.Goaway/Echo'],
        [':authority', '127.0.0.1'], ['content-type', 'application/grpc'],
        ['x-pad', 'a'.repeat(700)]
      ]);

      // Server must still serve a normal authenticated gRPC call
      const ok = await sendGrpcCall(session, '/sec.Goaway/Echo', [frameGrpcMessage(M.encode({ text: 'alive' }))]);
      expect(ok.status).toBe(GrpcStatus.OK);
      expect(M.decode(ok.messages[0]!).text).toBe('alive');
    } finally {
      session.close();
      await handle.stop(50);
    }

    // 5. Draining path: open raw HTTP/2 socket before stop(), then hit draining branch with HEADERS + GOAWAY(2)
    const drainSrv = createGrpcServer({ drainTimeoutMs: 400 }).service('sec.GoawayDrain', {
      Hold: {
        request: M,
        response: M,
        async handler(_req: any, ctx) {
          await new Promise((r) => setTimeout(r, 150));
          if (ctx.signal.aborted) return { text: 'aborted' };
          return { text: 'done' };
        }
      }
    });
    const drainHandle = await drainSrv.listen(0, { host: '127.0.0.1' });
    const holdSession = openSession(drainHandle.port);
    const drainSock = net.connect(drainHandle.port, '127.0.0.1');
    drainSock.on('error', () => {});
    try {
      await new Promise<void>((resolveOk) => drainSock.once('connect', () => {
        drainSock.write(Buffer.concat([
          Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii'),
          h2Frame(0x04, 0x00, 0, Buffer.alloc(0))
        ]));
        resolveOk();
      }));
      const holdCall = sendGrpcCall(holdSession, '/sec.GoawayDrain/Hold', [
        frameGrpcMessage(M.encode({ text: 'wait' }))
      ]).catch(() => null);
      await new Promise((r) => setTimeout(r, 30));
      const stopping = drainHandle.stop(400);
      const goaway = Buffer.alloc(8);
      goaway.writeUInt32BE(0, 0);
      goaway.writeUInt32BE(2, 4);
      drainSock.write(Buffer.concat([
        h2Frame(0x01, 0x04, 1, Buffer.concat([
          [':method', 'POST'], [':scheme', 'http'], [':path', '/sec.GoawayDrain/Hold'],
          [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
        ].map(([k, v]) => encLit(k!, v!)))),
        h2Frame(0x07, 0x00, 0, goaway)
      ]));
      await new Promise((r) => setTimeout(r, 30));
      drainSock.destroy();
      await stopping;
      await holdCall;
    } finally {
      drainSock.destroy();
      holdSession.close();
      process.removeListener('uncaughtException', onUncaught);
    }

    expect(uncaught).toEqual([]);
  });

  it('closes session outside the stream event on HEADERS+DATA+RST_STREAM bursts (nodejs/node#64850)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'barejs-grpc-rr-'));
    const srvFile = join(dir, 'srv.mjs');
    const distGrpc = resolve(process.cwd(), 'dist', 'grpc.js');
    const grpcSpecifier = existsSync(distGrpc)
      ? pathToFileURL(distGrpc).href
      : pathToFileURL(resolve(process.cwd(), 'src', 'grpc', 'index.ts')).href;
    writeFileSync(
      srvFile,
      `
import { proto, createGrpcServer } from ${JSON.stringify(grpcSpecifier)};
const M = proto.message({ t: proto.string(1) }, 'M');
let calls = 0;
const srv = createGrpcServer({ maxRstPerSecond: 100, drainTimeoutMs: 100 }).service('test.S', {
  Echo: { request: M, response: M, handler: (r) => { calls++; return { t: r.t }; } },
  Stats: { request: M, response: M, handler: () => ({ t: String(calls) }) }
});
const h = await srv.listen(0, { host: '127.0.0.1' });
console.log('READY ' + h.port);
`
    );

    const child = spawn(process.execPath, [srvFile], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    let sock: net.Socket | undefined;
    let session: http2.ClientHttp2Session | undefined;
    try {
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        let out = '';
        const timer = setTimeout(() => rejectPort(new Error(`Server child did not start. stderr=${stderr}`)), 10_000);
        child.stdout.on('data', (d) => {
          out += d.toString();
          const m = /READY (\d+)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolvePort(Number(m[1]));
          }
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timer);
          rejectPort(new Error(`Server child exited early code=${code} signal=${signal} stderr=${stderr}`));
        });
      });

      const h2Frame = (type: number, flags: number, id: number, payload: Buffer): Buffer => {
        const hdr = Buffer.alloc(9);
        hdr.writeUIntBE(payload.length, 0, 3);
        hdr[3] = type;
        hdr[4] = flags;
        hdr.writeUInt32BE(id >>> 0, 5);
        return Buffer.concat([hdr, payload]);
      };
      const encLit = (name: string, value: string): Buffer => {
        const nb = Buffer.from(name, 'ascii');
        const vb = Buffer.from(value, 'ascii');
        return Buffer.concat([Buffer.from([0, nb.length]), nb, Buffer.from([vb.length]), vb]);
      };
      const hd = Buffer.concat([
        encLit(':method', 'POST'),
        encLit(':scheme', 'http'),
        encLit(':path', '/test.S/Echo'),
        encLit(':authority', '127.0.0.1'),
        encLit('content-type', 'application/grpc')
      ]);
      const data = Buffer.from([0, 0, 0, 0, 2, 0x0a, 0x00]);
      const rst = Buffer.from([0, 0, 0, 8]);

      sock = net.connect(port, '127.0.0.1');
      sock.on('error', () => {});
      await new Promise<void>((resolveConn) => sock!.once('connect', resolveConn));
      sock.write(Buffer.concat([
        Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii'),
        h2Frame(0x04, 0x00, 0, Buffer.alloc(0))
      ]));

      let sid = 1;
      for (let batch = 0; batch < 4; batch++) {
        const frames: Buffer[] = [];
        for (let i = 0; i < 50; i++) {
          frames.push(
            h2Frame(0x01, 0x04, sid, hd),
            h2Frame(0x00, 0x00, sid, data),
            h2Frame(0x03, 0x00, sid, rst)
          );
          sid += 2;
        }
        sock.write(Buffer.concat(frames));
        await new Promise((r) => setTimeout(r, 10));
      }

      await new Promise((r) => setTimeout(r, 250));
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();

      const M = proto.message({ t: proto.string(1) }, 'M');
      session = openSession(port);
      const stats = await sendGrpcCall(session, '/test.S/Stats', [frameGrpcMessage(M.encode({ t: '' }))]);
      expect(stats.status).toBe(GrpcStatus.OK);
      const echoCalls = Number(M.decode(stats.messages[0]!).t);
      expect(echoCalls).toBeLessThanOrEqual(105);

      const ok = await sendGrpcCall(session, '/test.S/Echo', [frameGrpcMessage(M.encode({ t: 'alive' }))]);
      expect(ok.status).toBe(GrpcStatus.OK);
      expect(M.decode(ok.messages[0]!).t).toBe('alive');
    } finally {
      sock?.destroy();
      session?.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects __proto__ field name in proto.message()', () => {
    expect(() => proto.message({ ['__proto__']: proto.string(1) } as any)).toThrow(/__proto__/);
    expect(() => proto.message({ __proto__: proto.string(1) } as any)).toThrow(/__proto__/);
  });

  it('writes numbers of 64 bits and texts as every other library does', () => {
    const All = proto.message({ a: proto.int64(1), b: proto.uint64(2), c: proto.sint64(3), d: proto.int32(4), s: proto.string(5) }, 'All');
    const varint = (value: bigint) => {
      let v = BigInt.asUintN(64, value);
      const out: number[] = [];
      for (; v >= 128n; v >>= 7n) out.push(Number(v & 127n) | 128);
      return [...out, Number(v)];
    };
    const numbers = [1n, 127n, 128n, 2n ** 28n - 1n, 2n ** 28n, 2n ** 32n, 2n ** 53n + 1n, 2n ** 56n, 2n ** 63n - 1n, -1n, -128n, -(2n ** 31n), -(2n ** 63n)];
    for (const n of numbers) {
      const d = Number(BigInt.asIntN(32, n));
      const bytes = All.encode({ a: n, b: BigInt.asUintN(64, n), c: n, d, s: '' });
      expect([...bytes]).toEqual([8, ...varint(n), 16, ...varint(n), 24, ...varint((n << 1n) ^ (n >> 63n)), ...(d !== 0 ? [32, ...varint(BigInt(d))] : [])]);
      expect(All.decode(bytes)).toMatchObject({ a: n, b: BigInt.asUintN(64, n), c: n, d });
    }
    const texts = ['a', 'x'.repeat(64), 'x'.repeat(65), 'ສະບາຍດີ', `${'x'.repeat(63)}é`, '\ufeffb', '\0\x7f\x80', '\ud800!', '😀'.repeat(50)];
    for (const s of texts) {
      const utf8 = new TextEncoder().encode(s);
      const bytes = All.encode({ a: 0n, b: 0n, c: 0n, d: 0, s });
      expect([...bytes]).toEqual([42, ...varint(BigInt(utf8.length)), ...utf8]);
      expect((All.decode(bytes) as any).s).toBe(new TextDecoder('utf-8', { ignoreBOM: true }).decode(utf8));
    }
  });
});

