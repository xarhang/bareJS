/** gRPC: Proto3 wire codec, framing, middleware gate, error redaction, and HTTP/2 server limits. */
import http2 from 'node:http2';
import type { Rng } from '../../prng.ts';
import { fail, sleep, type Area, type Target } from '../core.ts';

type Case =
  | { kind: 'proto'; raw: number[]; maxDepth: number; text: string; num: number }
  | { kind: 'framing'; flag: number; len: number; cuts: number[]; body: number[]; maxBytes: number }
  | {
      kind: 'server';
      auth: 'none' | 'bad' | 'valid';
      method: 'POST' | 'GET';
      ct: 'grpc' | 'grpc+proto' | 'json';
      path: '/fuzz.Svc/Echo' | '/fuzz.Svc/Fail' | '/fuzz.Svc/Missing';
      payload: number[];
      timeout: string;
      resetFlood: number;
      rawFlag: number;
      rawLen: number;
    };

const SECRET = 'fuzz-grpc-secret-0123456789abcdef';

async function callRaw(
  session: http2.ClientHttp2Session,
  headers: http2.OutgoingHttpHeaders,
  body: Uint8Array,
  decodeFrame: (max: number, cb: (p: Uint8Array) => void) => any
): Promise<{ status: number; message: string; frames: Uint8Array[] }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: { status: number; message: string; frames: Uint8Array[] }) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    const timer = setTimeout(() => done({ status: -1, message: 'timeout', frames: [] }), 2500);
    let req: http2.ClientHttp2Stream;
    try {
      req = session.request(headers);
    } catch {
      clearTimeout(timer);
      done({ status: -2, message: 'request-throw', frames: [] });
      return;
    }
    let resH: http2.IncomingHttpHeaders = {};
    let trH: http2.IncomingHttpHeaders = {};
    const frames: Uint8Array[] = [];
    const dec = decodeFrame(1024 * 1024, (p) => frames.push(p.slice()));
    req.on('response', (h) => { resH = h; });
    req.on('trailers', (t) => { trH = t; });
    req.on('data', (c: Uint8Array) => { try { dec.push(c); } catch {} });
    req.on('error', () => { clearTimeout(timer); done({ status: -3, message: 'stream-error', frames }); });
    req.on('end', () => {
      clearTimeout(timer);
      done({
        status: Number(trH['grpc-status'] ?? resH['grpc-status'] ?? 0),
        message: String(trH['grpc-message'] ?? resH['grpc-message'] ?? ''),
        frames
      });
    });
    if (body.byteLength > 0) req.write(body);
    req.end();
  });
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
    fail('grpc: proto round-trip changed valid values', { sample, decoded });
  }

  // Adversarial raw bytes: must decode safely or throw a regular Error without polluting Object.prototype
  const bytes = Uint8Array.from(c.raw.slice(0, 2048), (b) => b & 0xff);
  try {
    const out = Msg.decode(bytes, { maxDepth: Math.max(1, Math.min(c.maxDepth, 16)) });
    if (Object.prototype.hasOwnProperty.call(out.m, '__proto__') || Object.prototype.hasOwnProperty.call(out.m, 'constructor')) {
      fail('grpc: prototype-pollution key accepted in proto map', { keys: Object.keys(out.m) });
    }
  } catch {}
  if (({} as any).polluted !== undefined) {
    fail('grpc: Object.prototype polluted by proto decode', {});
  }

  return [`proto:${bytes.byteLength}`];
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

const runServer = async (c: Extract<Case, { kind: 'server' }>, t: Target): Promise<string[]> => {
  const main = await t.lib();
  const G = await t.lib('grpc');
  const Msg = G.proto.message({ text: G.proto.string(1) }, 'Msg');
  let echoCalls = 0;

  const svc = G.defineService('fuzz.Svc', {
    Echo: {
      request: Msg,
      response: Msg,
      handler(req: { text: string }) {
        echoCalls++;
        return { text: req.text };
      }
    },
    Fail: {
      request: Msg,
      response: Msg,
      handler() {
        throw new Error('SECRET_FUZZ_DETAIL');
      }
    }
  });

  const app = new main.BareJS();
  app.use(main.csrf());
  app.use(main.bareAuth(SECRET));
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

  const token = await main.createToken({ sub: 'fuzz' }, SECRET);
  const session = http2.connect(`http://127.0.0.1:${plugin.port}`);
  session.on('error', () => {});
  t.cleanup(() => { try { session.close(); } catch {} });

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
  if (c.auth === 'bad') headers.authorization = 'Bearer bad-token';
  if (c.auth === 'valid') headers.authorization = `Bearer ${token}`;
  if (c.timeout) headers['grpc-timeout'] = c.timeout;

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

  if (c.method === 'POST' && (c.ct === 'grpc' || c.ct === 'grpc+proto') && c.path !== '/fuzz.Svc/Missing' && c.auth !== 'valid') {
    if (echoCalls > 0) fail('grpc: unauthenticated call reached handler', { c, res, echoCalls });
    if (res.status !== G.GrpcStatus.UNAUTHENTICATED && res.status >= 0) {
      fail('grpc: unauthenticated call returned wrong status', { c, res });
    }
  }
  if (c.path === '/fuzz.Svc/Fail' && c.auth === 'valid' && res.message.includes('SECRET_FUZZ_DETAIL')) {
    fail('grpc: internal error leaked details', { res });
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

  return [`server:${c.auth}:${c.path}:${res.status}`];
};

const area: Area<Case> = {
  id: 18,
  name: 'grpc',
  title: 'gRPC: Proto3 wire codec, framing, middleware gate and HTTP/2 server',
  engines: ['bun', 'http'],
  free: ['raw', 'cuts', 'body', 'payload', 'text', 'num', 'timeout'],
  seeds: [
    { kind: 'proto', raw: [0x22, 0x02, 0xff, 0xfe], maxDepth: 8, text: 'hello', num: -42 },
    { kind: 'proto', raw: [0x10, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02], maxDepth: 8, text: 'ລາວ', num: 1 },
    { kind: 'framing', flag: 1, len: 4, cuts: [2, 3], body: [1, 2, 3, 4], maxBytes: 1024 },
    { kind: 'framing', flag: 0, len: 5_000_000, cuts: [5], body: [], maxBytes: 4096 },
    { kind: 'framing', flag: 0, len: 4, cuts: [1, 1, 1, 1, 1, 2, 2], body: [1, 2, 3, 4], maxBytes: 1024 },
    { kind: 'server', auth: 'none', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1 },
    { kind: 'server', auth: 'bad', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1 },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Fail', payload: [], timeout: '', resetFlood: 0, rawFlag: 0, rawLen: -1 },
    { kind: 'server', auth: 'valid', method: 'POST', ct: 'grpc', path: '/fuzz.Svc/Echo', payload: [0xff], timeout: '', resetFlood: 15, rawFlag: 0, rawLen: 999_999 }
  ],
  gen(r: Rng): Case {
    const k = r.int(0, 2);
    if (k === 0) {
      return {
        kind: 'proto',
        raw: Array.from({ length: r.int(0, 48) }, () => r.int(0, 255)),
        maxDepth: r.pick([1, 2, 4, 8, 16]),
        text: r.pick(['', 'abc', 'ລາວ', '__proto__', 'a'.repeat(40)]),
        num: r.int(-100_000, 100_000)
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
    return {
      kind: 'server',
      auth: r.pick(['none', 'bad', 'valid']),
      method: r.pick(['POST', 'POST', 'POST', 'GET']),
      ct: r.pick(['grpc', 'grpc+proto', 'json']),
      path: r.pick(['/fuzz.Svc/Echo', '/fuzz.Svc/Fail', '/fuzz.Svc/Missing']),
      payload: Array.from({ length: r.int(0, 16) }, () => r.int(0, 255)),
      timeout: r.pick(['', '', '500m', 'bad']),
      resetFlood: r.bool(0.15) ? r.int(11, 18) : 0,
      rawFlag: r.pick([0, 0, 0, 1, 2]),
      rawLen: r.pick([-1, -1, 0, 2, 999_999])
    };
  },
  async run(c, t) {
    if (c.kind === 'proto') return runProto(c, t);
    if (c.kind === 'framing') return runFraming(c, t);
    return runServer(c, t);
  }
};

export default area;
