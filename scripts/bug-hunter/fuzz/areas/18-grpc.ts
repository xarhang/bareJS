/** gRPC: Proto3 wire codec, framing, metadata injection, path confusion, isolation, error exposure, streaming, proxy spoofing, lifecycle, and protoc parity. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Rng } from '../../prng.ts';
import { fail, sleep, type Area, type Target } from '../core.ts';

type FailShape = 'error' | 'string' | 'null' | 'object' | 'aggregate' | 'cause' | 'mw-throw';
type LifecycleMode = 'encode-fail-unary' | 'encode-fail-cstream' | 'long-timeout' | 'cancel-interceptor' | 'small-chunks' | 'protoc-parity' | '1-byte-frames' | 'toproto-server';

type RawH2Op =
  | { op: 'settings'; ack: boolean; raw: number[] }
  | { op: 'headers'; sid: number; endStream: boolean; mode: 'ok' | 'missing' | 'get' | 'bad-ct' | 'big-hdr' | 'garbage'; raw: number[] }
  | { op: 'data'; sid: number; endStream: boolean; raw: number[] }
  | { op: 'rst'; sid: number; code: number }
  | { op: 'rst-burst'; count: number; withData: boolean; code: number }
  | { op: 'goaway'; lastSid: number; code: number; debug: number[] }
  | { op: 'window'; sid: number; inc: number }
  | { op: 'raw-frame'; type: number; flags: number; sid: number; raw: number[] };

type Case =
  | { kind: 'proto'; raw: number[]; maxDepth: number; text: string; num: number; slowMode: 'none' | 'unknown' | 'repeated' | 'nested' }
  | { kind: 'framing'; flag: number; len: number; cuts: number[]; body: number[]; maxBytes: number }
  | { kind: 'metadata'; msg: string; metaKey: string; metaVal: string; binVal: string; throwErr: boolean }
  | {
      kind: 'server';
      auth: 'none' | 'bad' | 'valid';
      method: 'POST' | 'GET';
      ct: 'grpc' | 'grpc+proto' | 'json';
      path: string;
      authority: string;
      payload: number[];
      timeout: string;
      resetFlood: number;
      rawFlag: number;
      rawLen: number;
      failShape: FailShape;
      concurrent: boolean;
      proxyCheck: boolean;
    }
  | {
      kind: 'stream';
      mode: 'server-stream' | 'client-stream' | 'bidi-stream';
      action: 'normal' | 'cancel' | 'truncated' | 'oversized' | 'throw' | 'kept-open';
      count: number;
    }
  | { kind: 'lifecycle'; mode: LifecycleMode; withTimeout: boolean; mapKey: string; partA: number; partB: number }
  | { kind: 'raw-h2'; preface: 'valid' | 'bad' | 'short'; ops: RawH2Op[]; cutMid: boolean }
  | { kind: 'same-port'; first: 'http' | 'preface' | 'hello' | 'noise'; raw: number[]; bodyLength: number; cuts: number[]; leave: 'stay' | 'end' | 'cut' };

let cachedHasProtoc: boolean | undefined;
const hasProtoc = (): boolean => {
  if (cachedHasProtoc === undefined) {
    try {
      cachedHasProtoc = spawnSync('protoc', ['--version'], { encoding: 'utf8' }).status === 0;
    } catch {
      cachedHasProtoc = false;
    }
  }
  return cachedHasProtoc;
};

const SECRET = 'fuzz-grpc-secret-0123456789abcdef';
const LEAK = 'SECRET_FUZZ_DETAIL_LEAK_TOKEN';
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]*$/;
const LOOPBACK_RE = /^(?:127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/;

const ADVERSARIAL_PATHS = [
  '/fuzz.Svc/Echo',
  '/fuzz.Svc/Fail',
  '/fuzz.Svc/Admin',
  '/fuzz.Svc/Missing',
  '//fuzz.Svc/Echo',
  '/fuzz.Svc/../fuzz.Svc/Echo',
  '/fuzz.Svc/../fuzz.Svc/Admin',
  '/fuzz.Svc/%45cho',
  '/fuzz.Svc/%41dmin',
  '/fuzz.Svc/Echo?x=1',
  '/fuzz.Svc\\Echo',
  '/fuzz.Svc/' + 'x'.repeat(300)
];

const ADVERSARIAL_AUTHORITIES = [
  '',
  '127.0.0.1',
  'evil.com/admin?',
  'user@127.0.0.1',
  'bad host',
  '127.0.0.1:99999'
];

const FAIL_SHAPES: FailShape[] = ['error', 'string', 'null', 'object', 'aggregate', 'cause', 'mw-throw'];

interface CallResult {
  status: number;
  message: string;
  frames: Uint8Array[];
  resHeaders: http2.IncomingHttpHeaders;
  trailers: http2.IncomingHttpHeaders;
}

async function callRaw(
  session: http2.ClientHttp2Session,
  headers: http2.OutgoingHttpHeaders,
  body: Uint8Array | Uint8Array[],
  decodeFrame: (max: number, cb: (p: Uint8Array) => void) => any,
  cancelAfterMs?: number
): Promise<CallResult> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: CallResult) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const timer = setTimeout(() => {
      done({ status: -1, message: 'timeout', frames: [], resHeaders: {}, trailers: {} });
    }, 2500);
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let req: http2.ClientHttp2Stream;
    try {
      req = session.request(headers);
    } catch {
      clearTimeout(timer);
      done({ status: -2, message: 'request-throw', frames: [], resHeaders: {}, trailers: {} });
      return;
    }
    let resHeaders: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders = {};
    const frames: Uint8Array[] = [];
    const dec = decodeFrame(1024 * 1024, (p) => frames.push(p.slice()));
    req.on('response', (h) => { resHeaders = h; });
    req.on('trailers', (t) => { trailers = t; });
    req.on('data', (c: Uint8Array) => { try { dec.push(c); } catch {} });
    req.on('error', () => {
      clearTimeout(timer);
      if (cancelTimer) clearTimeout(cancelTimer);
      done({ status: -3, message: 'stream-error', frames, resHeaders, trailers });
    });
    req.on('end', () => {
      clearTimeout(timer);
      if (cancelTimer) clearTimeout(cancelTimer);
      done({
        status: Number(trailers['grpc-status'] ?? resHeaders['grpc-status'] ?? 0),
        message: String(trailers['grpc-message'] ?? resHeaders['grpc-message'] ?? ''),
        frames,
        resHeaders,
        trailers
      });
    });
    try {
      if (Array.isArray(body)) {
        for (const chunk of body) {
          if (chunk.byteLength > 0) req.write(chunk);
        }
      } else if (body.byteLength > 0) {
        req.write(body);
      }
      if (cancelAfterMs !== undefined) {
        cancelTimer = setTimeout(() => {
          try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
          clearTimeout(timer);
          done({ status: -4, message: 'cancelled', frames, resHeaders, trailers });
        }, cancelAfterMs);
      } else {
        req.end();
      }
    } catch {
      clearTimeout(timer);
      if (cancelTimer) clearTimeout(cancelTimer);
      done({ status: -3, message: 'write-error', frames, resHeaders, trailers });
    }
  });
}

function connectSession(port: number, t: Target): http2.ClientHttp2Session {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  t.cleanup(() => { try { session.close(); } catch {} });
  return session;
}

const runProto = async (c: Extract<Case, { kind: 'proto' }>, t: Target): Promise<string[]> => {
  const { proto } = await t.lib('grpc');
  const Inner = proto.message({ label: proto.string(1), n: proto.int32(2) });
  const Msg = proto.message({
    a: proto.int32(1),
    b: proto.int64(2),
    u: proto.uint32(3),
    s: proto.string(4),
    r: proto.repeated(proto.int32(5)),
    m: proto.map(6, proto.string(1), proto.string(2)),
    sub: proto.nested(7, Inner)
  });

  // Round-trip invariance for valid JS values
  const safeText = c.text.toWellFormed();
  const sample = {
    a: c.num | 0,
    b: BigInt(c.num | 0),
    u: c.num >>> 0,
    s: safeText,
    r: [c.num | 0, -(c.num | 0)],
    m: { k: safeText },
    sub: { label: safeText, n: c.num | 0 }
  };
  const encoded = Msg.encode(sample);
  const decoded = Msg.decode(encoded, { maxDepth: Math.max(1, Math.min(c.maxDepth, 32)) });
  if (decoded.s !== safeText || decoded.a !== sample.a || decoded.u !== sample.u) {
    fail('grpc: proto round-trip changed valid values', {
      sample: { ...sample, b: String(sample.b) },
      decoded: { ...decoded, b: String(decoded.b) }
    });
  }

  // Adversarial raw bytes: must decode safely or throw a regular Error without polluting Object.prototype
  const bytes = Uint8Array.from(c.raw.slice(0, 2048), (b) => b & 0xff);
  try {
    const out = Msg.decode(bytes, { maxDepth: Math.max(1, Math.min(c.maxDepth, 16)) });
    if (Object.getPrototypeOf(out.m) !== null) {
      fail('grpc: decoded proto map did not use null prototype', {});
    }
  } catch {}
  if (({} as any).polluted !== undefined) {
    fail('grpc: Object.prototype polluted by proto decode', {});
  }

  // Split submessage merge invariant (Bug 7b)
  const p1 = Msg.encode({ a: 0, b: 0n, u: 0, s: '', r: [], m: {}, sub: { label: 'hi', n: 0 } });
  const p2 = Msg.encode({ a: 0, b: 0n, u: 0, s: '', r: [], m: {}, sub: { label: '', n: c.num | 0 } });
  const combined = new Uint8Array(p1.byteLength + p2.byteLength);
  combined.set(p1, 0);
  combined.set(p2, p1.byteLength);
  const merged = Msg.decode(combined, { maxDepth: 8 });
  if (merged.sub?.label !== 'hi' || merged.sub?.n !== (c.num | 0)) {
    fail('grpc: split submessage fields were overwritten instead of merged', { merged: merged.sub, num: c.num | 0 });
  }

  // Slow-input CPU bound check (CWE-407 / CWE-770): up to 8 KB adversarial payloads must decode in < 200ms
  if (c.slowMode !== 'none') {
    let hostile: Uint8Array;
    if (c.slowMode === 'unknown') {
      // Many 2-byte unknown varint fields (field 99, wire type 0)
      const pairs = 2000;
      hostile = new Uint8Array(pairs * 3);
      for (let i = 0; i < pairs; i++) {
        hostile[i * 3] = 0x98; // (99 << 3) | 0 varint low
        hostile[i * 3 + 1] = 0x06; // varint high
        hostile[i * 3 + 2] = 0x01;
      }
    } else if (c.slowMode === 'repeated') {
      // Many repeated int32 entries (field 5)
      const count = 2000;
      hostile = new Uint8Array(count * 2);
      for (let i = 0; i < count; i++) {
        hostile[i * 2] = (5 << 3) | 0;
        hostile[i * 2 + 1] = i & 0x7f;
      }
    } else {
      // Deeply nested field 7 wire wrapper exceeding maxDepth
      const depth = 64;
      let buf = new Uint8Array([0x08, 0x01]);
      for (let i = 0; i < depth; i++) {
        const next = new Uint8Array(2 + buf.byteLength);
        next[0] = (7 << 3) | 2;
        next[1] = buf.byteLength & 0x7f;
        if (buf.byteLength > 127) {
          const capped = new Uint8Array(2 + 4);
          capped[0] = (7 << 3) | 2;
          capped[1] = 4;
          capped.set(buf.subarray(0, 4), 2);
          buf = capped;
        } else {
          next.set(buf, 2);
          buf = next;
        }
      }
      hostile = buf;
    }
    const t0 = performance.now();
    try {
      Msg.decode(hostile, { maxDepth: 32 });
    } catch {}
    const elapsed = performance.now() - t0;
    if (elapsed > 200) {
      fail('grpc: proto decode exceeded 200ms CPU bound', { slowMode: c.slowMode, elapsed, bytes: hostile.byteLength });
    }
  }

  return [`proto:${bytes.byteLength}:${c.slowMode}`];
};

const runFraming = async (c: Extract<Case, { kind: 'framing' }>, t: Target): Promise<string[]> => {
  const { createGrpcFrameDecoder, GrpcError, GrpcStatus } = await t.lib('grpc');
  const maxBytes = Math.max(1, Math.min(c.maxBytes, 65_536));
  const len = Math.max(0, c.len >>> 0);
  const body = Uint8Array.from(c.body.slice(0, 4096), (b) => b & 0xff);
  const header = new Uint8Array(5);
  header[0] = c.flag & 0xff;
  new DataView(header.buffer).setUint32(1, len, false);
  const full = new Uint8Array(5 + body.byteLength);
  full.set(header, 0);
  full.set(body, 5);

  const got: Uint8Array[] = [];
  let threw: any;
  const dec = createGrpcFrameDecoder(maxBytes, (p: Uint8Array) => got.push(p.slice()));
  let at = 0;
  try {
    for (const step of c.cuts.slice(0, 32)) {
      if (at >= full.byteLength) break;
      const n = Math.max(1, Math.abs(step) % 64);
      dec.push(full.subarray(at, at + n));
      at += n;
    }
    if (at < full.byteLength) dec.push(full.subarray(at));
  } catch (err) {
    threw = err;
  }

  if (header[0] === 1) {
    if (!(threw instanceof GrpcError) || threw.status !== GrpcStatus.UNIMPLEMENTED) {
      fail('grpc: compressed frame not rejected with UNIMPLEMENTED', { flag: header[0], threw: String(threw) });
    }
  } else if (header[0] !== 0) {
    if (!(threw instanceof GrpcError) || threw.status !== GrpcStatus.INTERNAL) {
      fail('grpc: invalid compression flag not rejected with INTERNAL', { flag: header[0], threw: String(threw) });
    }
  } else if (len > maxBytes) {
    if (!(threw instanceof GrpcError) || threw.status !== GrpcStatus.RESOURCE_EXHAUSTED) {
      fail('grpc: oversized frame not rejected with RESOURCE_EXHAUSTED from header', { len, maxBytes, threw: String(threw) });
    }
    if (dec.hasIncomplete()) {
      fail('grpc: frame decoder kept bytes after rejecting oversized header', { len, maxBytes });
    }
  } else if (len === body.byteLength && (got.length !== 1 || threw)) {
    fail('grpc: valid framed payload failed to decode across splits', { len, got: got.length, threw: String(threw) });
  }
  return [`framing:${header[0]}:${len > maxBytes}`];
};

const runMetadata = async (c: Extract<Case, { kind: 'metadata' }>, t: Target): Promise<string[]> => {
  const G = await t.lib('grpc');
  // Unit fuzz encodeGrpcMessage for lone surrogates, CR/LF, NUL, DEL, Unicode (CWE-93 / CWE-113)
  let encodedMsg = '';
  try {
    encodedMsg = G.encodeGrpcMessage(c.msg);
  } catch (err) {
    fail('grpc: encodeGrpcMessage threw on adversarial string', { msg: c.msg, err: String(err) });
  }
  if (!PRINTABLE_ASCII_RE.test(encodedMsg)) {
    fail('grpc: encodeGrpcMessage emitted non-printable or control char', { msg: c.msg, encodedMsg });
  }

  // Live server test: hostile metadata on responseMetadata, trailers, and GrpcError.metadata
  const Msg = G.proto.message({ text: G.proto.string(1) }, 'MetaMsg');
  const hostileMeta: Record<string, string | string[]> = {
    [c.metaKey]: c.metaVal,
    'x-bad-bin': c.binVal,
    'x-crlf': 'a\r\nx-injected: 1',
    'x-nul': 'a\0b',
    'x-safe': 'ok',
    ':status': '500',
    'grpc-status': '0',
    'content-type': 'text/html',
    '__proto__': 'polluted'
  };
  const srv = G.createGrpcServer({ drainTimeoutMs: 100 }).service('fuzz.Meta', {
    Test: {
      request: Msg,
      response: Msg,
      handler(req: { text: string }, ctx: any) {
        Object.assign(ctx.responseMetadata, hostileMeta);
        Object.assign(ctx.trailers, hostileMeta);
        if (c.throwErr) {
          throw new G.GrpcError(G.GrpcStatus.INVALID_ARGUMENT, c.msg, hostileMeta);
        }
        return { text: req.text };
      }
    },
    Ping: {
      request: Msg,
      response: Msg,
      handler: () => ({ text: 'pong' })
    }
  });
  const handle = await srv.listen(0, { host: '127.0.0.1' });
  t.cleanup(() => handle.stop(50));
  const session = connectSession(handle.port, t);

  const res = await callRaw(
    session,
    { ':method': 'POST', ':path': '/fuzz.Meta/Test', 'content-type': 'application/grpc', te: 'trailers' },
    G.frameGrpcMessage(Msg.encode({ text: 'hi' })),
    G.createGrpcFrameDecoder
  );
  const expected = c.throwErr ? G.GrpcStatus.INVALID_ARGUMENT : G.GrpcStatus.OK;
  if (res.status !== expected) {
    fail('grpc: hostile metadata altered call status or crashed server', { c, expected, res });
  }
  if (res.resHeaders['x-injected'] !== undefined || res.trailers['x-injected'] !== undefined) {
    fail('grpc: CRLF header injection succeeded in metadata', { resHeaders: res.resHeaders, trailers: res.trailers });
  }
  if (res.resHeaders['content-type'] === 'text/html') {
    fail('grpc: reserved content-type header overwritten by metadata', { resHeaders: res.resHeaders });
  }
  if (({} as any).polluted !== undefined) {
    fail('grpc: Object.prototype polluted by metadata', {});
  }

  const check = await callRaw(
    session,
    { ':method': 'POST', ':path': '/fuzz.Meta/Ping', 'content-type': 'application/grpc', te: 'trailers' },
    G.frameGrpcMessage(Msg.encode({ text: 'ping' })),
    G.createGrpcFrameDecoder
  );
  if (check.status !== G.GrpcStatus.OK) {
    fail('grpc: server stopped answering after hostile metadata call', { c, check });
  }
  return [`metadata:${c.throwErr}:${res.status}`];
};

const runServer = async (c: Extract<Case, { kind: 'server' }>, t: Target): Promise<string[]> => {
  const main = await t.lib();
  const G = await t.lib('grpc');
  const Msg = G.proto.message({ text: G.proto.string(1) }, 'Msg');
  let echoCalls = 0;
  let adminCalls = 0;
  const seenPeerIps: string[] = [];

  const svc = G.defineService('fuzz.Svc', {
    Echo: {
      request: Msg,
      response: Msg,
      async handler(req: { text: string }, ctx: any) {
        echoCalls++;
        seenPeerIps.push(ctx.peerIp);
        if (c.concurrent) {
          const rid = String(ctx.metadata['x-req-id'] ?? '');
          const delay = Number(rid.replace(/\D/g, '')) % 5;
          await sleep(delay * 2);
          ctx.responseMetadata['x-echo-id'] = rid;
          ctx.trailers['x-tr-id'] = rid;
          return { text: `${String(ctx.user?.sub ?? '')}:${rid}` };
        }
        return { text: req.text };
      }
    },
    Admin: {
      request: Msg,
      response: Msg,
      handler() {
        adminCalls++;
        return { text: 'admin-secret' };
      }
    },
    Fail: {
      request: Msg,
      response: Msg,
      handler() {
        switch (c.failShape) {
          case 'string':
            throw LEAK;
          case 'null':
            throw null;
          case 'object':
            throw { message: LEAK, stack: LEAK };
          case 'aggregate':
            throw new AggregateError([new Error(LEAK)], LEAK);
          case 'cause':
            throw new Error('outer', { cause: new Error(LEAK) });
          default:
            throw new Error(LEAK);
        }
      }
    }
  });

  const app = new main.BareJS();
  app.use(main.csrf());
  if (c.proxyCheck) {
    app.use(main.rateLimit({ max: 2, windowMs: 60_000 }));
  }
  app.use(main.bareAuth(SECRET));
  app.use((ctx: any, next: () => any) => {
    const pathname = new URL(ctx.req.url).pathname;
    if (pathname.endsWith('/Admin') || pathname.toLowerCase().includes('%41dmin')) {
      return new Response(JSON.stringify({ message: 'forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (ctx.req.headers.get('x-trigger-mw-throw') === '1') {
      throw new Error(LEAK);
    }
    return next();
  });
  const plugin = G.grpc({
    port: 0,
    host: '127.0.0.1',
    maxMessageBytes: 4096,
    maxRstPerSecond: 10,
    drainTimeoutMs: 200,
    services: [svc]
  });
  app.use(plugin);
  t.cleanup(() => app.stop(true));
  await app.listen(0, '127.0.0.1', false);

  for (let i = 0; i < 200 && !plugin.port; i++) await sleep(5);
  if (!plugin.port) fail('grpc: companion server did not bind', {});

  const session = connectSession(plugin.port, t);
  const token = await main.createToken({ sub: 'fuzz' }, SECRET);

  // Proxy / X-Forwarded-For spoofing check (CWE-348)
  if (c.proxyCheck) {
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await callRaw(
        session,
        {
          ':method': 'POST',
          ':path': '/fuzz.Svc/Echo',
          'content-type': 'application/grpc',
          authorization: `Bearer ${token}`,
          'x-forwarded-for': `10.0.0.${i + 1}`,
          te: 'trailers'
        },
        G.frameGrpcMessage(Msg.encode({ text: `p${i}` })),
        G.createGrpcFrameDecoder
      );
      statuses.push(r.status);
    }
    if (statuses[0] !== G.GrpcStatus.OK || statuses[1] !== G.GrpcStatus.OK || statuses[2] !== G.GrpcStatus.RESOURCE_EXHAUSTED) {
      fail('grpc: x-forwarded-for spoofed rateLimit bucket when trustProxy is false', { statuses });
    }
    for (const ip of seenPeerIps) {
      if (!LOOPBACK_RE.test(ip)) {
        fail('grpc: ctx.peerIp forged by x-forwarded-for', { seenPeerIps });
      }
    }
    return ['server:proxy-check:ok'];
  }

  // Concurrent multi-user isolation on shared HTTP/2 session (CWE-200 / CWE-362)
  if (c.concurrent) {
    const count = 6;
    const tokens = await Promise.all(
      Array.from({ length: count }, (_, i) => main.createToken({ sub: `u${i}` }, SECRET))
    );
    const results = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        callRaw(
          session,
          {
            ':method': 'POST',
            ':path': '/fuzz.Svc/Echo',
            'content-type': 'application/grpc',
            authorization: `Bearer ${tokens[i]}`,
            'x-req-id': `r${i}`,
            te: 'trailers'
          },
          G.frameGrpcMessage(Msg.encode({ text: `msg-${i}` })),
          G.createGrpcFrameDecoder
        )
      )
    );
    for (let i = 0; i < count; i++) {
      const r = results[i]!;
      if (r.status !== G.GrpcStatus.OK || r.frames.length !== 1) {
        fail('grpc: concurrent call failed', { i, r });
      }
      const decoded = Msg.decode(r.frames[0]!);
      if (decoded.text !== `u${i}:r${i}`) {
        fail('grpc: concurrent user/state cross-contamination', { i, expected: `u${i}:r${i}`, got: decoded.text });
      }
      if (r.resHeaders['x-echo-id'] !== `r${i}` || r.trailers['x-tr-id'] !== `r${i}`) {
        fail('grpc: concurrent responseMetadata/trailers cross-contamination', { i, resHeaders: r.resHeaders, trailers: r.trailers });
      }
    }
    return ['server:concurrent:6:ok'];
  }

  if (c.resetFlood > 0) {
    const evil = http2.connect(`http://127.0.0.1:${plugin.port}`);
    evil.on('error', () => {});
    for (let i = 0; i < Math.min(c.resetFlood, 20); i++) {
      try {
        const s = evil.request({ ':method': 'POST', ':path': '/fuzz.Svc/Echo', 'content-type': 'application/grpc' });
        s.on('error', () => {});
        s.close(http2.constants.NGHTTP2_CANCEL);
      } catch {}
    }
    await sleep(20);
    try { evil.close(); } catch {}
  }

  const headers: http2.OutgoingHttpHeaders = {
    ':method': c.method,
    ':path': c.path,
    'content-type': c.ct === 'grpc' ? 'application/grpc' : c.ct === 'grpc+proto' ? 'application/grpc+proto' : 'application/json',
    te: 'trailers'
  };
  if (c.authority) headers[':authority'] = c.authority;
  if (c.auth === 'bad') headers.authorization = 'Bearer bad-token';
  if (c.auth === 'valid') headers.authorization = `Bearer ${token}`;
  if (c.timeout) headers['grpc-timeout'] = c.timeout;
  if (c.failShape === 'mw-throw' && c.auth === 'valid') headers['x-trigger-mw-throw'] = '1';

  let body: Uint8Array;
  if (c.rawFlag !== 0 || c.rawLen >= 0) {
    const h = new Uint8Array(5);
    h[0] = c.rawFlag & 0xff;
    new DataView(h.buffer).setUint32(1, Math.max(0, c.rawLen) >>> 0, false);
    const p = Uint8Array.from(c.payload.slice(0, 64), (b) => b & 0xff);
    body = new Uint8Array(5 + p.byteLength);
    body.set(h, 0);
    body.set(p, 5);
  } else {
    body = G.frameGrpcMessage(Msg.encode({ text: 'ok' }));
  }

  const res = await callRaw(session, headers, body, G.createGrpcFrameDecoder);

  // Never allow unauthenticated calls to invoke handlers
  if (c.auth !== 'valid' && (echoCalls > 0 || adminCalls > 0)) {
    fail('grpc: unauthenticated call reached handler', { c, res, echoCalls, adminCalls });
  }
  // Guarded Admin must never invoke handler
  if (adminCalls > 0) {
    fail('grpc: guarded Admin handler was invoked', { c, res, adminCalls });
  }
  const zeroDeadline = /^0+[HMSmun]$/.test(c.timeout);
  if (c.method === 'POST' && (c.ct === 'grpc' || c.ct === 'grpc+proto') && c.path === '/fuzz.Svc/Admin' && c.auth === 'valid' && c.failShape !== 'mw-throw') {
    if (res.status !== G.GrpcStatus.PERMISSION_DENIED && !(zeroDeadline && res.status === G.GrpcStatus.DEADLINE_EXCEEDED) && res.status >= 0) {
      fail('grpc: guarded Admin returned wrong status', { c, res });
    }
  }
  if (c.method === 'POST' && (c.ct === 'grpc' || c.ct === 'grpc+proto') && c.path === '/fuzz.Svc/Echo' && c.auth !== 'valid') {
    if (res.status !== G.GrpcStatus.UNAUTHENTICATED && !(zeroDeadline && res.status === G.GrpcStatus.DEADLINE_EXCEEDED) && res.status >= 0) {
      fail('grpc: unauthenticated call returned wrong status', { c, res });
    }
  }
  // Error redaction across all shapes (Area 17 style)
  if (res.message.includes(LEAK) || JSON.stringify(res.trailers).includes(LEAK)) {
    fail('grpc: internal error leaked details', { failShape: c.failShape, res });
  }
  const isRegistered = c.path === '/fuzz.Svc/Echo' || c.path === '/fuzz.Svc/Fail';
  const badFrame = c.rawFlag !== 0 || c.rawLen > 4096 || (c.rawLen >= 0 && c.rawLen !== Math.min(c.payload.length, 64));
  if (c.method === 'POST' && (c.ct === 'grpc' || c.ct === 'grpc+proto') && c.auth === 'valid' && isRegistered && res.status >= 0) {
    const fails = c.failShape === 'mw-throw' || (c.path === '/fuzz.Svc/Fail' && !badFrame);
    // Bytes that are not a message never get to the handler that throws
    let isMessage = true;
    if (fails && c.failShape !== 'mw-throw') {
      try {
        Msg.decode(body.subarray(5));
      } catch {
        isMessage = false;
      }
    }
    if (fails) {
      const expected = isMessage ? G.GrpcStatus.INTERNAL : G.GrpcStatus.INVALID_ARGUMENT;
      if (res.status !== expected && !(zeroDeadline && res.status === G.GrpcStatus.DEADLINE_EXCEEDED)) {
        fail(isMessage ? 'grpc: unexpected error status for internal throw' : 'grpc: unexpected error status for a message that is not protobuf', { c, res });
      }
    }
  }

  // Server must still serve valid authenticated call (without Origin, verifying csrf() bypass)
  const check = await callRaw(
    session,
    {
      ':method': 'POST',
      ':path': '/fuzz.Svc/Echo',
      'content-type': 'application/grpc',
      authorization: `Bearer ${token}`,
      te: 'trailers'
    },
    G.frameGrpcMessage(Msg.encode({ text: 'ping' })),
    G.createGrpcFrameDecoder
  );
  if (check.status !== G.GrpcStatus.OK) {
    fail('grpc: server stopped answering valid calls after adversarial request', { c, check });
  }

  return [`server:${c.auth}:${c.failShape}:${res.status}`];
};

const runStream = async (c: Extract<Case, { kind: 'stream' }>, t: Target): Promise<string[]> => {
  const G = await t.lib('grpc');
  const Msg = G.proto.message({ data: G.proto.bytes(1), seq: G.proto.int32(2) }, 'StreamMsg');
  const n = Math.max(1, Math.min(c.count, 5));

  const srv = G.createGrpcServer({ maxMessageBytes: 1024, drainTimeoutMs: 100 }).service('fuzz.Stream', {
    ServerStream: {
      kind: 'server-stream',
      request: Msg,
      response: Msg,
      async *handler(_req: any, ctx: any) {
        for (let i = 0; i < n; i++) {
          if (ctx.signal.aborted) return;
          if (c.action === 'throw' && i === 0) throw new Error(LEAK);
          yield { data: new Uint8Array([i]), seq: i };
          if (c.action === 'cancel') await sleep(40);
        }
      }
    },
    ClientStream: {
      kind: 'client-stream',
      request: Msg,
      response: Msg,
      async handler(stream: AsyncIterable<any>) {
        let count = 0;
        for await (const _item of stream) {
          count++;
          if (c.action === 'throw') throw new Error(LEAK);
          if (c.action === 'kept-open') break;
        }
        return { data: new Uint8Array([count]), seq: count };
      }
    },
    BidiStream: {
      kind: 'bidi-stream',
      request: Msg,
      response: Msg,
      async *handler(stream: AsyncIterable<any>, ctx: any) {
        for await (const item of stream) {
          if (ctx.signal.aborted) return;
          if (c.action === 'throw') throw new Error(LEAK);
          yield item;
          if (c.action === 'kept-open') return;
        }
      }
    },
    Ping: {
      request: Msg,
      response: Msg,
      handler: () => ({ data: new Uint8Array([1]), seq: 1 })
    }
  });
  const handle = await srv.listen(0, { host: '127.0.0.1' });
  t.cleanup(() => handle.stop(50));
  const session = connectSession(handle.port, t);

  const method =
    c.mode === 'server-stream' ? '/fuzz.Stream/ServerStream' : c.mode === 'client-stream' ? '/fuzz.Stream/ClientStream' : '/fuzz.Stream/BidiStream';

  let frames: Uint8Array[];
  if (c.action === 'oversized') {
    frames = [G.frameGrpcMessage(Msg.encode({ data: new Uint8Array(2048).fill(0x41), seq: 1 }))];
  } else if (c.action === 'truncated') {
    frames = [new Uint8Array([0, 0, 0, 0, 10, 0x08, 0x01])];
  } else if (c.mode === 'server-stream') {
    frames = [G.frameGrpcMessage(Msg.encode({ data: new Uint8Array([0]), seq: 0 }))];
  } else {
    frames = Array.from({ length: n }, (_, i) =>
      G.frameGrpcMessage(Msg.encode({ data: new Uint8Array([i]), seq: i }))
    );
  }

  // The handler replies while the client keeps its request open: the server must end it, or the
  // connection has one place less for each such call (GHSA-jx5x-3mcr-qp8r)
  if (c.action === 'kept-open' && c.mode !== 'server-stream') {
    const req = session.request({ ':method': 'POST', ':path': method, 'content-type': 'application/grpc', te: 'trailers' });
    let status: unknown;
    req.on('trailers', (h) => { status = h['grpc-status']; });
    req.on('error', () => {});
    req.resume();
    const closed = new Promise<boolean>((resolve) => req.once('close', () => resolve(true)));
    for (const frame of frames) req.write(frame);
    const ended = await Promise.race([closed, sleep(2500).then(() => false)]);
    req.close();
    if (!ended || status !== '0') fail('grpc: a call that is answered stays open', { c, ended, status });
    return [`stream:${c.mode}:${c.action}:0`];
  }

  const res = await callRaw(
    session,
    { ':method': 'POST', ':path': method, 'content-type': 'application/grpc', te: 'trailers' },
    frames,
    G.createGrpcFrameDecoder,
    c.action === 'cancel' ? 15 : undefined
  );

  if (res.message.includes(LEAK) || JSON.stringify(res.trailers).includes(LEAK)) {
    fail('grpc: streaming error leaked details', { c, res });
  }
  if (c.action === 'normal' && res.status !== G.GrpcStatus.OK) {
    fail('grpc: normal stream call failed', { c, res });
  }
  if (c.action === 'throw' && res.status >= 0 && res.status !== G.GrpcStatus.INTERNAL) {
    fail('grpc: streaming throw returned wrong status', { c, res });
  }
  if (c.action === 'oversized' && c.mode !== 'server-stream' && res.status >= 0 && res.status !== G.GrpcStatus.RESOURCE_EXHAUSTED) {
    fail('grpc: oversized stream frame not rejected with RESOURCE_EXHAUSTED', { c, res });
  }

  // Health-check unary call (open fresh session if client-side cancel tore it down)
  const checkSession = session.closed || session.destroyed ? connectSession(handle.port, t) : session;
  const check = await callRaw(
    checkSession,
    { ':method': 'POST', ':path': '/fuzz.Stream/Ping', 'content-type': 'application/grpc', te: 'trailers' },
    G.frameGrpcMessage(Msg.encode({ data: new Uint8Array([0]), seq: 0 })),
    G.createGrpcFrameDecoder
  );
  if (check.status !== G.GrpcStatus.OK) {
    fail('grpc: stream server stopped answering after adversarial stream', { c, check });
  }

  return [`stream:${c.mode}:${c.action}:${res.status}`];
};

const runLifecycle = async (c: Extract<Case, { kind: 'lifecycle' }>, t: Target): Promise<string[]> => {
  if (c.mode === '1-byte-frames' || c.mode === 'toproto-server') {
    return runExtraLifecycle(c, t);
  }
  const G = await t.lib('grpc');
  const Msg = G.proto.message({ a: G.proto.int32(1) }, 'LifeMsg');
  const BadReply = G.proto.message({ big: G.proto.int64(1) }, 'LifeBad');

  if (c.mode === 'small-chunks') {
    const size = 1024 * 1024;
    const payload = new Uint8Array(size).fill(0x42);
    const framed = G.frameGrpcMessage(payload);
    let got: Uint8Array | undefined;
    const dec = G.createGrpcFrameDecoder(size, (p: Uint8Array) => { got = p; });
    const t0 = performance.now();
    for (let off = 0; off < framed.byteLength; off += 64) {
      dec.push(framed.subarray(off, Math.min(off + 64, framed.byteLength)));
    }
    const elapsed = performance.now() - t0;
    if (!got || got.byteLength !== size) fail('grpc: small-chunk frame decode corrupted payload', { len: got?.byteLength });
    if (elapsed > 500) fail('grpc: small-chunk frame decode exceeded 500ms', { elapsed });
    return ['lifecycle:small-chunks:ok'];
  }

  if (c.mode === 'protoc-parity') {
    const Enum1 = { UNKNOWN: 0, A: 1 } as const;
    const Enum2 = { UNKNOWN: 0, B: 1 } as const;
    const Sub = G.proto.message({ a: G.proto.int32(1), b: G.proto.int32(2) }, 'PSub');
    const Wrap = G.proto.message({
      sub: G.proto.nested(1, Sub),
      labels: G.proto.map(2, G.proto.string(1), G.proto.string(2)),
      e1: G.proto.enum(3, Enum1),
      e2: G.proto.enum(4, Enum2)
    }, 'PWrap');

    const aVal = (c.partA | 0) || 5;
    const bVal = (c.partB | 0) || 7;
    const key = /^[A-Za-z0-9_]+$/.test(c.mapKey) ? c.mapKey : 'constructor';
    const part1 = Wrap.encode({ sub: { a: aVal, b: 0 }, labels: { [key]: 'v1' }, e1: 1, e2: 0 });
    const part2 = Wrap.encode({ sub: { a: 0, b: bVal }, labels: {}, e1: 0, e2: 1 });
    const merged = new Uint8Array(part1.byteLength + part2.byteLength);
    merged.set(part1, 0);
    merged.set(part2, part1.byteLength);
    const decoded = Wrap.decode(merged);
    if (decoded.sub?.a !== aVal || decoded.sub?.b !== bVal || decoded.labels[key] !== 'v1') {
      fail('grpc: submessage merge or map key failed', { key, aVal, bVal, decoded });
    }
    if (hasProtoc()) {
      const idl = G.toProto([
        G.defineService('fuzz.Calc', {
          Op: { request: Wrap, response: Wrap, handler: (x: any) => x }
        })
      ]);
      const dir = mkdtempSync(join(tmpdir(), 'barejs-fuzz-proto-'));
      try {
        const pf = join(dir, 'calc.proto');
        const df = join(dir, 'calc.desc');
        writeFileSync(pf, idl);
        const compile = spawnSync('protoc', [`-I${dir}`, `--descriptor_set_out=${df}`, pf], { encoding: 'utf8' });
        if (compile.status !== 0) {
          fail('grpc: toProto() rejected by protoc', { stderr: compile.stderr, idl });
        }
        const decOut = spawnSync('protoc', [`-I${dir}`, '--decode=fuzz.PWrap', pf], { input: merged });
        if (decOut.status !== 0) {
          fail('grpc: protoc could not decode merged wire bytes', { stderr: decOut.stderr?.toString('utf8') });
        }
        const txt = decOut.stdout.toString('utf8');
        if (!txt.includes(`a: ${aVal}`) || !txt.includes(`b: ${bVal}`) || !txt.includes(`key: "${key}"`)) {
          fail('grpc: decoded message diverged from protoc', { key, aVal, bVal, txt });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return ['lifecycle:protoc-parity:ok'];
  }

  if (c.mode === 'encode-fail-unary' || c.mode === 'encode-fail-cstream') {
    const origErr = console.error;
    console.error = () => {};
    t.cleanup(() => { console.error = origErr; });
    const srv = G.createGrpcServer({ drainTimeoutMs: 100 }).service('fuzz.Enc', {
      Unary: { request: Msg, response: BadReply, handler: () => ({ big: 1.5 as any }) },
      CStream: {
        kind: 'client-stream',
        request: Msg,
        response: BadReply,
        async handler(stream: AsyncIterable<any>) {
          for await (const _ of stream) {}
          return { big: 1.5 as any };
        }
      }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    t.cleanup(() => handle.stop(50));
    const session = connectSession(handle.port, t);
    const headers: http2.OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': c.mode === 'encode-fail-unary' ? '/fuzz.Enc/Unary' : '/fuzz.Enc/CStream',
      'content-type': 'application/grpc',
      te: 'trailers'
    };
    if (c.withTimeout) headers['grpc-timeout'] = '1S';
    const res = await callRaw(session, headers, G.frameGrpcMessage(Msg.encode({ a: 1 })), G.createGrpcFrameDecoder);
    if (res.status !== G.GrpcStatus.INTERNAL) {
      fail('grpc: encode failure did not return INTERNAL promptly', { mode: c.mode, withTimeout: c.withTimeout, res });
    }
    return [`lifecycle:${c.mode}:${res.status}`];
  }

  if (c.mode === 'long-timeout') {
    const srv = G.createGrpcServer({ defaultTimeoutMs: 30 * 24 * 60 * 60 * 1000, drainTimeoutMs: 100 }).service('fuzz.Long', {
      Ping: { request: Msg, response: Msg, handler: (req: any) => req }
    });
    const handle = await srv.listen(0, { host: '127.0.0.1' });
    t.cleanup(() => handle.stop(50));
    const session = connectSession(handle.port, t);
    const headers: http2.OutgoingHttpHeaders = {
      ':method': 'POST',
      ':path': '/fuzz.Long/Ping',
      'content-type': 'application/grpc',
      te: 'trailers'
    };
    if (c.withTimeout) headers['grpc-timeout'] = '2592000S';
    const res = await callRaw(session, headers, G.frameGrpcMessage(Msg.encode({ a: 7 })), G.createGrpcFrameDecoder);
    if (res.status !== G.GrpcStatus.OK) {
      fail('grpc: >24.8-day timeout triggered prematurely', { withTimeout: c.withTimeout, res });
    }
    return [`lifecycle:long-timeout:${c.withTimeout}`];
  }

  // cancel-interceptor
  let handlerCalls = 0;
  const srv = G.createGrpcServer({ drainTimeoutMs: 5000 })
    .use(async (_ctx: any, next: () => Promise<void>) => {
      await sleep(15);
      await next();
    })
    .service('fuzz.CancelMw', {
      Ping: { request: Msg, response: Msg, handler: (req: any) => { handlerCalls++; return req; } }
    });
  const handle = await srv.listen(0, { host: '127.0.0.1' });
  const session = connectSession(handle.port, t);
  const streams: http2.ClientHttp2Stream[] = [];
  for (let i = 0; i < 5; i++) {
    try {
      const s = session.request({ ':method': 'POST', ':path': '/fuzz.CancelMw/Ping', 'content-type': 'application/grpc', te: 'trailers' });
      s.on('error', () => {});
      streams.push(s);
    } catch {}
  }
  await sleep(3);
  for (const s of streams) {
    try { s.close(http2.constants.NGHTTP2_CANCEL); } catch {}
  }
  await sleep(30);
  const t0 = performance.now();
  await handle.stop(5000);
  const stopMs = performance.now() - t0;
  if (stopMs > 800 || handlerCalls > 0) {
    fail('grpc: cancelled call during async interceptor leaked into stop() or ran handler', { stopMs, handlerCalls });
  }
  return ['lifecycle:cancel-interceptor:ok'];
};

const runExtraLifecycle = async (c: Extract<Case, { kind: 'lifecycle' }>, t: Target): Promise<string[]> => {
  const G = await t.lib('grpc');
  if (c.mode === '1-byte-frames') {
    const gc = () => {
      try { (globalThis as any).Bun?.gc?.(true); } catch {}
      try { (globalThis as any).gc?.(); } catch {}
    };
    const size = 512 * 1024;
    const payload = new Uint8Array(size);
    payload[0] = 0x2a;
    payload[size - 1] = 0x55;
    const framed = G.frameGrpcMessage(payload);
    let got: Uint8Array | undefined;
    gc();
    const before = process.memoryUsage();
    const dec = G.createGrpcFrameDecoder(size, (p: Uint8Array) => { got = p; });
    const t0 = performance.now();
    for (let i = 0; i < framed.byteLength - 1; i++) {
      dec.push(new Uint8Array([framed[i]!]));
    }
    const elapsed = performance.now() - t0;
    gc();
    const after = process.memoryUsage();
    const heapDelta = after.heapUsed - before.heapUsed;
    if (!dec.hasIncomplete() || got !== undefined) {
      fail('grpc: 1-byte incomplete frame fired early or dropped state', {});
    }
    if (elapsed > 1000 || heapDelta > 48 * 1024 * 1024) {
      fail('grpc: 1-byte chunks exceeded time or memory bound', { elapsed, heapDelta });
    }
    dec.push(new Uint8Array([framed[framed.byteLength - 1]!]));
    if (!got || got.byteLength !== size || got[0] !== 0x2a || got[size - 1] !== 0x55) {
      fail('grpc: 1-byte chunks corrupted decoded frame', { len: got?.byteLength });
    }
    return ['lifecycle:1-byte-frames:ok'];
  }

  // toproto-server: mismatch rejection, shared enum dedup, and calling live server using parsed .proto path
  const Shared = { UNKNOWN: 0, OK: 1 } as const;
  const M = G.proto.message({ a: G.proto.int32(1), e1: G.proto.enum(2, Shared), e2: G.proto.enum(3, Shared) }, 'ParityReq');
  const mkSvc = (name: string) => G.defineService(name, { Call: { request: M, response: M, handler: (x: any) => x } });

  const badCombos: Array<[any[], string | undefined]> = [
    [[mkSvc('calc.Calculator'), mkSvc('user.Users')], undefined],
    [[mkSvc('calc.Calculator'), mkSvc('Echo')], undefined],
    [[mkSvc('Echo')], 'interop'],
    [[mkSvc('calc.Calculator')], 'other']
  ];
  for (const [svcs, pkg] of badCombos) {
    let threw = false;
    try { G.toProto(svcs, pkg); } catch { threw = true; }
    if (!threw) fail('grpc: toProto() silently accepted mismatched package/service names', { names: svcs.map((s) => s.name), pkg });
  }

  const svcName = c.withTimeout ? 'fuzz.ParitySvc' : 'PlainParitySvc';
  const srv = G.createGrpcServer({ drainTimeoutMs: 50 }).service(svcName, {
    Call: { request: M, response: M, handler: (x: any) => ({ a: x.a + 1, e1: x.e1, e2: x.e2 }) }
  });
  const idl = srv.toProto();
  const enumMatches = idl.match(/^enum /gm) ?? [];
  if (enumMatches.length !== 1) {
    fail('grpc: shared enum object emitted more than once in toProto()', { count: enumMatches.length, idl });
  }
  const pkg = /^package\s+([^;\s]+);/m.exec(idl)?.[1];
  const svc = /^service\s+([^\s{]+)\s*\{/m.exec(idl)?.[1];
  const rpc = /^\s*rpc\s+([^\s(]+)\s*\(/m.exec(idl)?.[1];
  const pathFromProto = `/${pkg ? `${pkg}.` : ''}${svc}/${rpc}`;
  if (pathFromProto !== `/${svcName}/Call`) {
    fail('grpc: toProto() path diverged from registered server path', { pathFromProto, expected: `/${svcName}/Call`, idl });
  }
  const handle = await srv.listen(0, { host: '127.0.0.1' });
  t.cleanup(() => handle.stop(50));
  const session = connectSession(handle.port, t);
  const res = await callRaw(
    session,
    { ':method': 'POST', ':path': pathFromProto, 'content-type': 'application/grpc', te: 'trailers' },
    G.frameGrpcMessage(M.encode({ a: 9, e1: 1, e2: 1 })),
    G.createGrpcFrameDecoder
  );
  if (res.status !== G.GrpcStatus.OK || res.frames.length !== 1) {
    fail('grpc: live call using path parsed from toProto() failed', { pathFromProto, res });
  }
  if (M.decode(res.frames[0]!).a !== 10) {
    fail('grpc: live call using path parsed from toProto() returned wrong value', { pathFromProto });
  }
  return [`lifecycle:toproto-server:${c.withTimeout ? 'pkg' : 'plain'}`];
};

const h2Frame = (type: number, flags: number, streamId: number, payload: Buffer): Buffer => {
  const hdr = Buffer.alloc(9);
  hdr.writeUIntBE(payload.byteLength & 0xffffff, 0, 3);
  hdr[3] = type & 0xff;
  hdr[4] = flags & 0xff;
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

const encHpackBlock = (pairs: Array<[string, string]>): Buffer =>
  Buffer.concat(
    pairs.map(([k, v]) => {
      const kb = Buffer.from(k, 'ascii');
      const vb = Buffer.from(v, 'ascii');
      return Buffer.concat([Buffer.from([0x00]), encHpackInt(kb.byteLength), kb, encHpackInt(vb.byteLength), vb]);
    })
  );

const buildRawH2Bytes = (c: Extract<Case, { kind: 'raw-h2' }>): Buffer => {
  const parts: Buffer[] = [];
  if (c.preface === 'valid') parts.push(Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'ascii'));
  else if (c.preface === 'short') parts.push(Buffer.from('PRI * HTTP/2.0\r\n', 'ascii'));
  else parts.push(Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n', 'ascii'));

  for (const op of c.ops.slice(0, 12)) {
    const rawArr = Array.isArray((op as any).raw) ? (op as any).raw : [];
    const dbgArr = Array.isArray((op as any).debug) ? (op as any).debug : [];
    const sid = ((op as any).sid ?? 1) & 0x7fffffff;
    if (op.op === 'settings') {
      parts.push(h2Frame(0x04, op.ack ? 0x01 : 0x00, 0, Buffer.from(rawArr.slice(0, 24).map((b: number) => b & 0xff))));
    } else if (op.op === 'headers') {
      const flags = 0x04 | (op.endStream ? 0x01 : 0x00);
      let block: Buffer;
      if (op.mode === 'ok') {
        block = encHpackBlock([
          [':method', 'POST'], [':scheme', 'http'], [':path', '/fuzz.Raw/Echo'],
          [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
        ]);
      } else if (op.mode === 'missing') {
        block = encHpackBlock([
          [':method', 'POST'], [':scheme', 'http'], [':path', '/x'],
          [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
        ]);
      } else if (op.mode === 'get') {
        block = encHpackBlock([
          [':method', 'GET'], [':scheme', 'http'], [':path', '/fuzz.Raw/Echo'],
          [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
        ]);
      } else if (op.mode === 'bad-ct') {
        block = encHpackBlock([
          [':method', 'POST'], [':scheme', 'http'], [':path', '/fuzz.Raw/Echo'],
          [':authority', '127.0.0.1'], ['content-type', 'application/json']
        ]);
      } else if (op.mode === 'big-hdr') {
        block = encHpackBlock([
          [':method', 'POST'], [':scheme', 'http'], [':path', '/fuzz.Raw/Echo'],
          [':authority', '127.0.0.1'], ['content-type', 'application/grpc'],
          ['x-pad', 'a'.repeat(700)]
        ]);
      } else {
        block = Buffer.from(rawArr.slice(0, 64).map((b: number) => b & 0xff));
      }
      parts.push(h2Frame(0x01, flags, sid, block));
    } else if (op.op === 'data') {
      parts.push(h2Frame(0x00, op.endStream ? 0x01 : 0x00, sid, Buffer.from(rawArr.slice(0, 64).map((b: number) => b & 0xff))));
    } else if (op.op === 'rst') {
      const p = Buffer.alloc(4);
      p.writeUInt32BE(((op as any).code ?? 0) >>> 0, 0);
      parts.push(h2Frame(0x03, 0x00, sid, p));
    } else if (op.op === 'rst-burst') {
      const hd = encHpackBlock([
        [':method', 'POST'], [':scheme', 'http'], [':path', '/fuzz.Raw/Echo'],
        [':authority', '127.0.0.1'], ['content-type', 'application/grpc']
      ]);
      const data = Buffer.from([0, 0, 0, 0, 2, 0x0a, 0x00]);
      const rst = Buffer.alloc(4);
      rst.writeUInt32BE((op.code ?? 8) >>> 0, 0);
      const count = Math.max(1, Math.min(80, op.count | 0));
      let nextSid = 1;
      for (let i = 0; i < count; i++) {
        parts.push(h2Frame(0x01, 0x04, nextSid, hd));
        if (op.withData) parts.push(h2Frame(0x00, 0x00, nextSid, data));
        parts.push(h2Frame(0x03, 0x00, nextSid, rst));
        nextSid += 2;
      }
    } else if (op.op === 'goaway') {
      const dbg = Buffer.from(dbgArr.slice(0, 16).map((b: number) => b & 0xff));
      const p = Buffer.alloc(8 + dbg.byteLength);
      p.writeUInt32BE(((op as any).lastSid ?? 0) & 0x7fffffff, 0);
      p.writeUInt32BE(((op as any).code ?? 0) >>> 0, 4);
      dbg.copy(p, 8);
      parts.push(h2Frame(0x07, 0x00, 0, p));
    } else if (op.op === 'window') {
      const p = Buffer.alloc(4);
      p.writeUInt32BE(((op as any).inc ?? 0) >>> 0, 0);
      parts.push(h2Frame(0x08, 0x00, sid, p));
    } else {
      parts.push(h2Frame((op as any).type ?? 0, (op as any).flags ?? 0, sid, Buffer.from(rawArr.slice(0, 64).map((b: number) => b & 0xff))));
    }
  }
  const all = Buffer.concat(parts);
  return c.cutMid && all.byteLength > 2 ? all.subarray(0, Math.floor(all.byteLength / 2)) : all;
};

const runRawH2 = async (c: Extract<Case, { kind: 'raw-h2' }>, t: Target): Promise<string[]> => {
  const G = await t.lib('grpc');
  const M = G.proto.message({ text: G.proto.string(1) }, 'RawEcho');
  const srv = G.createGrpcServer({
    maxHeaderListBytes: 512,
    maxMessageBytes: 4096,
    maxRstPerSecond: 20,
    drainTimeoutMs: 100
  }).service('fuzz.Raw', {
    Echo: { request: M, response: M, handler: (x: { text: string }) => ({ text: x.text }) }
  });
  const handle = await srv.listen(0, { host: '127.0.0.1' });
  t.cleanup(() => handle.stop(50));

  const bytes = buildRawH2Bytes(c);
  await new Promise<void>((resolveOk) => {
    const sock = net.connect(handle.port, '127.0.0.1');
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolveOk();
    };
    sock.on('error', done);
    sock.on('close', done);
    sock.on('connect', () => {
      try { sock.write(bytes); } catch {}
      setTimeout(done, 15);
    });
    setTimeout(done, 100);
  });

  // Server must still accept and answer a normal gRPC call cleanly
  const session = connectSession(handle.port, t);
  const res = await callRaw(
    session,
    { ':method': 'POST', ':path': '/fuzz.Raw/Echo', 'content-type': 'application/grpc', te: 'trailers' },
    G.frameGrpcMessage(M.encode({ text: 'alive' })),
    G.createGrpcFrameDecoder
  );
  if (res.status !== G.GrpcStatus.OK || res.frames.length !== 1 || M.decode(res.frames[0]!).text !== 'alive') {
    fail('grpc: server failed valid call after raw HTTP/2 frame sequence', { c, res });
  }
  return [`raw-h2:${c.preface}:${c.ops.length}`];
};

/** HTTP and gRPC on one port: whatever a client starts with, in pieces of any size, and whenever it leaves. */
const runSamePort = async (c: Extract<Case, { kind: 'same-port' }>, t: Target): Promise<string[]> => {
  const G = await t.lib('grpc');
  const { BareJS } = await t.lib('index');
  const M = G.proto.message({ text: G.proto.string(1) }, 'SameEcho');
  const app = new BareJS();
  app.post('/len', async (ctx: any) => ({ n: (await ctx.req.arrayBuffer()).byteLength, ip: ctx.ip }));
  app.use(G.grpc({
    samePort: true,
    drainTimeoutMs: 100,
    services: [G.defineService('fuzz.Same', { Echo: { request: M, response: M, handler: (x: { text: string }) => x } })]
  }));
  const server = await app.listen(0, '127.0.0.1', false, { engine: 'http' });
  t.cleanup(() => app.stop(true));
  const { port } = server;

  const noise = Buffer.from(c.raw);
  const start = {
    http: Buffer.concat([Buffer.from(`POST /len HTTP/1.1\r\nhost: a\r\ncontent-length: ${c.bodyLength}\r\n\r\n`), Buffer.alloc(c.bodyLength, 80)]),
    preface: Buffer.concat([Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'), noise]),
    hello: Buffer.concat([Buffer.from([22, 3, 1, 0, noise.length]), noise]),
    noise
  }[c.first];
  let text = '';
  let closed = false;
  const socket = net.connect(port, '127.0.0.1');
  t.cleanup(() => socket.destroy());
  socket.on('error', () => {});
  socket.on('close', () => { closed = true; });
  socket.on('data', (d) => { text += d.toString('latin1'); });
  await new Promise((r) => socket.once('connect', r));
  socket.setNoDelay(true);
  let at = 0;
  for (const n of c.cuts) {
    if (at >= start.length || closed) break;
    socket.write(start.subarray(at, at + n));
    at += n;
    await sleep(1);
  }
  if (c.leave === 'cut') socket.destroy();
  else if (at < start.length && !closed) socket.write(start.subarray(at));
  if (c.leave === 'end') socket.end();
  if (c.first === 'http' && c.leave === 'stay') {
    const wanted = JSON.stringify({ n: c.bodyLength, ip: '127.0.0.1' });
    for (let i = 0; i < 400 && !text.includes(wanted); i++) await sleep(5);
    if (!text.startsWith('HTTP/1.1 200') || !text.includes(wanted)) fail('grpc: wrong HTTP reply on the shared port', { c, text: text.slice(0, 500) });
  }

  // Both still work for the next clients
  const res: any = await (await fetch(`http://127.0.0.1:${port}/len`, { method: 'POST', body: 'abc' })).json();
  if (res.n !== 3 || !LOOPBACK_RE.test(res.ip)) fail('grpc: HTTP on the shared port is broken', { c, res });
  const call = await callRaw(
    connectSession(port, t),
    { ':method': 'POST', ':path': '/fuzz.Same/Echo', 'content-type': 'application/grpc', te: 'trailers' },
    G.frameGrpcMessage(M.encode({ text: 'alive' })),
    G.createGrpcFrameDecoder
  );
  if (call.status !== G.GrpcStatus.OK || call.frames.length !== 1) fail('grpc: gRPC on the shared port is broken', { c, call });
  return [`same-port:${c.first}:${c.leave}`];
};

const area: Area<Case> = {
  id: 18,
  name: 'grpc',
  title: 'gRPC: Proto3, framing, metadata injection, path confusion, isolation, error exposure, streaming, proxy spoofing, lifecycle, raw-h2, one port with HTTP',
  engines: ['bun', 'http'],
  free: ['raw', 'cuts', 'body', 'payload', 'text', 'num', 'timeout', 'msg', 'metaKey', 'metaVal', 'binVal', 'mapKey', 'partA', 'partB', 'debug'],
  seeds: [
    { kind: 'proto', raw: [0x22, 0x02, 0xff, 0xfe], maxDepth: 8, text: 'hello', num: -42, slowMode: 'unknown' },
    { kind: 'proto', raw: [0x10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02], maxDepth: 8, text: 'ລາວ', num: 1, slowMode: 'nested' },
    { kind: 'framing', flag: 1, len: 4, cuts: [2, 3], body: [1, 2, 3, 4], maxBytes: 1024 },
    { kind: 'framing', flag: 0, len: 5_000_000, cuts: [5], body: [], maxBytes: 4096 },
    { kind: 'metadata', msg: 'lone\ud800surrogate\r\n\0', metaKey: 'x-test', metaVal: 'bad\r\nvalue', binVal: 'not!base64', throwErr: true },
    { kind: 'metadata', msg: 'ok ລາວ', metaKey: 'x-custom', metaVal: 'clean', binVal: 'YWJj', throwErr: false },
    { kind: 'server', auth: 'none', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', authority: '', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'error', concurrent: false, proxyCheck: false },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Admin', authority: 'evil.com/admin?', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'error', concurrent: false, proxyCheck: false },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/../fuzz.Svc/Admin', authority: 'user@127.0.0.1', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'error', concurrent: false, proxyCheck: false },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Fail', authority: '', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'aggregate', concurrent: false, proxyCheck: false },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', authority: '', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'mw-throw', concurrent: false, proxyCheck: false },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', authority: '', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'error', concurrent: true, proxyCheck: false },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', authority: '', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1, failShape: 'error', concurrent: false, proxyCheck: true },
    { kind: 'stream', mode: 'server-stream', action: 'throw', count: 2 },
    { kind: 'stream', mode: 'client-stream', action: 'oversized', count: 2 },
    { kind: 'stream', mode: 'bidi-stream', action: 'cancel', count: 3 },
    { kind: 'stream', mode: 'bidi-stream', action: 'truncated', count: 1 },
    { kind: 'stream', mode: 'client-stream', action: 'kept-open', count: 2 },
    { kind: 'stream', mode: 'bidi-stream', action: 'kept-open', count: 5 },
    { kind: 'lifecycle', mode: 'encode-fail-unary', withTimeout: true, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'encode-fail-cstream', withTimeout: false, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'long-timeout', withTimeout: true, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'cancel-interceptor', withTimeout: false, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'small-chunks', withTimeout: false, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'protoc-parity', withTimeout: false, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: '1-byte-frames', withTimeout: false, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'toproto-server', withTimeout: true, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'lifecycle', mode: 'toproto-server', withTimeout: false, mapKey: 'constructor', partA: 5, partB: 7 },
    { kind: 'raw-h2', preface: 'valid', cutMid: false, ops: [{ op: 'settings', ack: false, raw: [] }, { op: 'headers', sid: 1, endStream: false, mode: 'missing', raw: [] }, { op: 'goaway', lastSid: 0, code: 2, debug: [] }] },
    { kind: 'raw-h2', preface: 'valid', cutMid: false, ops: [{ op: 'settings', ack: false, raw: [] }, { op: 'headers', sid: 1, endStream: false, mode: 'get', raw: [] }, { op: 'goaway', lastSid: 0, code: 2, debug: [] }] },
    { kind: 'raw-h2', preface: 'valid', cutMid: false, ops: [{ op: 'settings', ack: false, raw: [] }, { op: 'headers', sid: 1, endStream: false, mode: 'bad-ct', raw: [] }, { op: 'goaway', lastSid: 0, code: 2, debug: [] }] },
    { kind: 'raw-h2', preface: 'valid', cutMid: false, ops: [{ op: 'settings', ack: false, raw: [] }, { op: 'headers', sid: 1, endStream: false, mode: 'big-hdr', raw: [] }, { op: 'goaway', lastSid: 0, code: 2, debug: [] }] },
    { kind: 'raw-h2', preface: 'valid', cutMid: false, ops: [{ op: 'headers', sid: 1, endStream: false, mode: 'garbage', raw: [0xff, 0xfe, 0x01] }, { op: 'data', sid: 1, endStream: true, raw: [0, 0, 0, 0, 9] }, { op: 'rst', sid: 1, code: 8 }, { op: 'goaway', lastSid: 1, code: 2, debug: [65] }] },
    { kind: 'same-port', first: 'http', raw: [], bodyLength: 70_000, cuts: [1, 1, 1, 1], leave: 'stay' },
    { kind: 'same-port', first: 'preface', raw: [], bodyLength: 0, cuts: [2], leave: 'end' },
    { kind: 'raw-h2', preface: 'bad', cutMid: true, ops: [{ op: 'raw-frame', type: 9, flags: 255, sid: 3, raw: [1, 2, 3, 4] }] },
    { kind: 'raw-h2', preface: 'valid', cutMid: false, ops: [{ op: 'settings', ack: false, raw: [] }, { op: 'rst-burst', count: 40, withData: true, code: 8 }] }
  ],
  gen(r: Rng): Case {
    const k = r.int(0, 8);
    if (k === 0) {
      return {
        kind: 'proto',
        raw: Array.from({ length: r.int(0, 48) }, () => r.int(0, 255)),
        maxDepth: r.pick([1, 2, 4, 8, 16]),
        text: r.pick(['', 'abc', 'ລາວ', '__proto__', 'constructor', '\ufeffbom', 'a'.repeat(40)]),
        num: r.int(-100_000, 100_000),
        slowMode: r.pick(['none', 'none', 'unknown', 'repeated', 'nested'])
      };
    }
    if (k === 1) {
      const len = r.pick([0, 4, 16, 4097, 5_000_000]);
      return {
        kind: 'framing',
        flag: r.pick([0, 0, 1, 2, 255]),
        len,
        cuts: Array.from({ length: r.int(1, 8) }, () => r.int(1, 16)),
        body: Array.from({ length: len <= 16 ? len : r.int(0, 16) }, () => r.int(0, 255)),
        maxBytes: r.pick([16, 1024, 4096])
      };
    }
    if (k === 2) {
      return {
        kind: 'metadata',
        msg: r.pick(['ok', 'lone\ud800', '\udfffend', 'a\r\nb\0c\x7f', 'ຂໍ້ຜິດພາດ']),
        metaKey: r.pick(['x-ok', 'x-bad\r\nkey', ':status', 'grpc-status', 'content-type', '__proto__', 'x-bin-bin']),
        metaVal: r.pick(['hello', 'a\r\nb', 'a\0b', 'non-ascii-ລາວ', '\x7f']),
        binVal: r.pick(['YWJj', 'bad!b64', 'a\r\nb']),
        throwErr: r.bool(0.5)
      };
    }
    if (k === 3) {
      const special = r.int(0, 9);
      return {
        kind: 'server',
        auth: r.pick(['none', 'bad', 'valid']),
        method: r.pick(['POST', 'POST', 'POST', 'GET']),
        ct: r.pick(['grpc', 'grpc+proto', 'json']),
        path: r.pick(ADVERSARIAL_PATHS),
        authority: r.pick(ADVERSARIAL_AUTHORITIES),
        payload: Array.from({ length: r.int(0, 16) }, () => r.int(0, 255)),
        timeout: r.pick(['', '', '500m', '2592000S', 'bad']),
        resetFlood: r.bool(0.1) ? r.int(11, 16) : 0,
        rawFlag: r.pick([0, 0, 0, 1, 2]),
        rawLen: r.pick([-1, -1, 0, 2, 999_999]),
        failShape: r.pick(FAIL_SHAPES),
        concurrent: special === 0,
        proxyCheck: special === 1
      };
    }
    if (k === 4) {
      return {
        kind: 'stream',
        mode: r.pick(['server-stream', 'client-stream', 'bidi-stream']),
        action: r.pick(['normal', 'cancel', 'truncated', 'oversized', 'throw', 'kept-open']),
        count: r.int(1, 4)
      };
    }
    if (k === 5) {
      return {
        kind: 'lifecycle',
        mode: r.pick(['encode-fail-unary', 'encode-fail-cstream', 'long-timeout', 'cancel-interceptor', 'small-chunks', 'protoc-parity', '1-byte-frames', 'toproto-server']),
        withTimeout: r.bool(0.5),
        mapKey: r.pick(['constructor', 'prototype', '__proto__', 'normal']),
        partA: r.int(1, 1000),
        partB: r.int(1, 1000)
      };
    }
    if (k === 6) {
      return {
        kind: 'same-port',
        first: r.pick(['http', 'http', 'preface', 'hello', 'noise']),
        raw: Array.from({ length: r.int(0, 60) }, () => r.pick([r.int(0, 255), 0x50, 0x52, 0x49, 0x20, 22, 0, 1])),
        bodyLength: r.pick([0, 1, 100, 70_000, 700_000]),
        cuts: Array.from({ length: r.int(0, 8) }, () => r.pick([1, 1, 2, 3, 10, 70, 5000])),
        leave: r.pick(['stay', 'stay', 'end', 'cut'])
      };
    }
    const opCount = r.int(1, 6);
    const ops: RawH2Op[] = [];
    for (let i = 0; i < opCount; i++) {
      const t = r.int(0, 7);
      if (t === 0) ops.push({ op: 'settings', ack: r.bool(0.4), raw: Array.from({ length: r.pick([0, 3, 6]) }, () => r.int(0, 255)) });
      else if (t === 1) ops.push({ op: 'headers', sid: r.pick([0, 1, 2, 3, 5]), endStream: r.bool(0.4), mode: r.pick(['ok', 'missing', 'get', 'bad-ct', 'big-hdr', 'garbage']), raw: Array.from({ length: r.int(0, 16) }, () => r.int(0, 255)) });
      else if (t === 2) ops.push({ op: 'data', sid: r.pick([0, 1, 3]), endStream: r.bool(0.5), raw: Array.from({ length: r.int(0, 20) }, () => r.int(0, 255)) });
      else if (t === 3) ops.push({ op: 'rst', sid: r.pick([0, 1, 3, 9]), code: r.pick([0, 1, 2, 8, 11]) });
      else if (t === 4) ops.push({ op: 'goaway', lastSid: r.pick([0, 1, 3]), code: r.pick([0, 1, 2, 7, 11, 255]), debug: Array.from({ length: r.int(0, 8) }, () => r.int(0, 255)) });
      else if (t === 5) ops.push({ op: 'window', sid: r.pick([0, 1]), inc: r.pick([0, 1, 65535, 0x80000000]) });
      else if (t === 6) ops.push({ op: 'rst-burst', count: r.int(25, 60), withData: r.bool(0.85), code: r.pick([0, 8, 11]) });
      else ops.push({ op: 'raw-frame', type: r.int(0, 15), flags: r.int(0, 255), sid: r.pick([0, 1, 2, 3]), raw: Array.from({ length: r.int(0, 16) }, () => r.int(0, 255)) });
    }
    return {
      kind: 'raw-h2',
      preface: r.pick(['valid', 'valid', 'valid', 'bad', 'short']),
      ops,
      cutMid: r.bool(0.15)
    };
  },
  async run(c, t) {
    if (c.kind === 'proto') return runProto(c, t);
    if (c.kind === 'framing') return runFraming(c, t);
    if (c.kind === 'metadata') return runMetadata(c, t);
    if (c.kind === 'stream') return runStream(c, t);
    if (c.kind === 'lifecycle') return runLifecycle(c, t);
    if (c.kind === 'raw-h2') return runRawH2(c, t);
    if (c.kind === 'same-port') return runSamePort(c, t);
    return runServer(c, t);
  }
};

export default area;
