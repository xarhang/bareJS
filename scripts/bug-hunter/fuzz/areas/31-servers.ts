/** Starting servers with every option: `listen()`, `listenCluster()`, TLS, and the numbers, limits and calls of `barejs/grpc`. */
import { spawn } from 'node:child_process';
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, Violation, type Area, type Target } from '../core.ts';
import { headerSafe } from '../net.ts';

type TlsWay = 'none' | 'text' | 'bytes' | 'paths' | 'files' | 'locked' | 'wrong' | 'half';
const NUMBERS = ['int32', 'int64', 'uint32', 'uint64', 'sint32', 'sint64', 'fixed32', 'fixed64', 'sfixed32', 'sfixed64', 'float', 'double', 'bool'] as const;
type NumberType = (typeof NUMBERS)[number];
type Case =
  | { kind: 'numbers'; items: Array<{ type: NumberType; n: string; wrap: 'plain' | 'optional' | 'repeated' | 'map' }> }
  | { kind: 'depth'; levels: number; maxDepth: number; shape: 'nested' | 'repeated' | 'map' }
  | { kind: 'frames'; allowCompressed: boolean; frames: Array<{ size: number; packed: boolean }>; cuts: number[]; resetAt: number; limit: number }
  | { kind: 'health'; initialStatus: number; maxListServices: number; steps: Array<{ do: 'set' | 'clear' | 'shutdown' | 'resume'; who: string; to: number }> }
  | { kind: 'status'; codes: number[] }
  | { kind: 'grpc'; plugin: boolean; grpcTls: 'none' | 'ca' | 'skip' | 'wrongName' | 'noCa'; reusePort: boolean; authorize: 'none' | 'ok' | 'refuse' | 'throw'; refuseWith: number; interceptors: Array<'pass' | 'state' | 'refuse'>; meta: string; pairs: number; maxHeaderListPairs: number; maxConcurrentStreams: number; calls: number; num: number; stopNow: boolean; levels: number; maxDepth: number; timeoutMs: number }
  | { kind: 'listen'; tls: TlsWay; wsMaxPayloadLength: number; msgs: number[]; http3: boolean; idleTimeout: number; maxRequestBodySize: number; send: number; trustProxy: boolean }
  | { kind: 'idle'; idleTimeout: number }
  | { kind: 'cluster'; tls: TlsWay; workers: number; maxRequestBodySize: number; trustProxy: boolean; drainTimeoutMs: number };

const same = (a: unknown, b: unknown): boolean => show(a) === show(b);
const show = (v: any): string => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `${x}n` : x instanceof Uint8Array ? [...x] : typeof x === 'number' && !Number.isFinite(x) ? String(x) : Object.is(x, -0) ? '-0' : x)) ?? 'undefined';
const isBun = typeof (globalThis as any).Bun !== 'undefined';
const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const clamp = (n: number, min: number, max: number): number => Math.max(min, Math.min(max, Math.floor(Number(n)) || 0));

/** A certificate for localhost and 127.0.0.1 that is valid for a day. */
const certificate = (passphrase?: string): { key: string; cert: string } => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = (tag: number, ...parts: Uint8Array[]): Buffer => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag, ...(b.length < 128 ? [b.length] : b.length < 256 ? [0x81, b.length] : [0x82, b.length >> 8, b.length & 255])]), b]); };
  const seq = (...p: Uint8Array[]) => der(0x30, ...p); const hex = (s: string) => Buffer.from(s, 'hex');
  const algorithm = seq(hex('06082a8648ce3d040302')); const name = seq(der(0x31, seq(hex('0603550403'), der(0x0c, Buffer.from('localhost')))));
  const time = (offset: number) => der(0x17, Buffer.from(new Date(Date.now() + offset).toISOString().replace(/[-:T]|\.\d+/g, '').slice(2)));
  const san = der(0xa3, seq(seq(hex('0603551d11'), der(0x04, seq(der(0x82, Buffer.from('localhost')), der(0x87, Buffer.from([127, 0, 0, 1])))))));
  const tbs = seq(hex('a003020102'), hex('020101'), algorithm, name, seq(time(-864e5), time(864e5)), name, publicKey.export({ type: 'spki', format: 'der' }) as Buffer, san);
  const cert = seq(tbs, algorithm, der(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`,
    key: createPrivateKey(privateKey.export({ type: 'pkcs8', format: 'pem' })).export({ type: 'pkcs8', format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) } as any) as string
  };
};
let certs: { open: ReturnType<typeof certificate>; locked: ReturnType<typeof certificate>; dir: string } | undefined;
const certsOf = () => {
  if (certs) return certs;
  const dir = mkdtempSync(join(tmpdir(), 'bare-fuzz-tls-'));
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  certs = { open: certificate(), locked: certificate('pw'), dir };
  for (const [n, c] of [['open', certs.open], ['locked', certs.locked]] as const) { writeFileSync(join(dir, `${n}.key`), c.key); writeFileSync(join(dir, `${n}.crt`), c.cert); }
  return certs;
};
const tlsOf = (way: TlsWay): any => {
  if (way === 'none') return undefined;
  const { open, locked, dir } = certsOf();
  switch (way) {
    case 'text': return { ...open, ca: open.cert };
    case 'bytes': return { key: Buffer.from(open.key), cert: Buffer.from(open.cert) };
    case 'paths': return { key: join(dir, 'open.key'), cert: join(dir, 'open.crt') };
    case 'files': return { keyFileName: join(dir, 'locked.key'), certFileName: join(dir, 'locked.crt'), passphrase: 'pw' };
    case 'locked': return { ...locked, passphrase: 'pw' };
    case 'wrong': return { ...locked, passphrase: 'no' };
    default: return { key: open.key };
  }
};
const request = (port: number, tls: boolean, o: { path?: string; body?: Buffer; headers?: any; agent?: any } = {}): Promise<{ status: number; body: string }> => new Promise((done, no) => {
  const { body, ...rest } = o;
  const r = (tls ? https : http).request({ host: '127.0.0.1', port, agent: false, method: body ? 'POST' : 'GET', rejectUnauthorized: false, timeout: 6000, ...rest } as any, (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => done({ status: res.statusCode!, body: b })); res.on('error', no); });
  r.on('error', no); r.on('timeout', () => r.destroy(new Error('no reply in 6 s'))); r.end(body);
});

// ---- the numbers of protobuf, against an encoder of its own ----------------------------------------------------------------
const varint = (v: bigint): number[] => { const out: number[] = []; let x = BigInt.asUintN(64, v); do { const b = Number(x & 127n); x >>= 7n; out.push(x > 0n ? b | 128 : b); } while (x > 0n); return out; };
const fixed = (size: number, set: (d: DataView) => void): number[] => { const d = new DataView(new ArrayBuffer(size)); set(d); return [...new Uint8Array(d.buffer)]; };
const isWide = (t: NumberType): boolean => /64$/.test(t);
/** The value of the type that is nearest to the text of a case. */
const valueOf = (type: NumberType, raw: string): number | bigint | boolean => {
  if (type === 'bool') return raw.length % 2 === 0;
  const n = Number(raw);
  if (type === 'float') return Math.fround(n);
  if (type === 'double') return n;
  let big: bigint; try { big = BigInt(raw); } catch { big = BigInt(Number.isFinite(n) ? Math.trunc(n) : 0); }
  const signed = !/^u|^fixed/.test(type);
  if (isWide(type)) return signed ? BigInt.asIntN(64, big) : BigInt.asUintN(64, big);
  return Number(signed ? BigInt.asIntN(32, big) : BigInt.asUintN(32, big));
};
const wireOf = (type: NumberType, v: any): { wire: number; bytes: number[] } => {
  switch (type) {
    case 'bool': return { wire: 0, bytes: [v ? 1 : 0] };
    case 'int32': case 'int64': case 'uint32': case 'uint64': return { wire: 0, bytes: varint(BigInt(v)) };
    case 'sint32': case 'sint64': { const b = BigInt(v); return { wire: 0, bytes: varint(b >= 0n ? b * 2n : -b * 2n - 1n) }; }
    case 'fixed32': return { wire: 5, bytes: fixed(4, (d) => d.setUint32(0, v, true)) };
    case 'sfixed32': return { wire: 5, bytes: fixed(4, (d) => d.setInt32(0, v, true)) };
    case 'float': return { wire: 5, bytes: fixed(4, (d) => d.setFloat32(0, v, true)) };
    case 'fixed64': return { wire: 1, bytes: fixed(8, (d) => d.setBigUint64(0, BigInt(v), true)) };
    case 'sfixed64': return { wire: 1, bytes: fixed(8, (d) => d.setBigInt64(0, BigInt(v), true)) };
    default: return { wire: 1, bytes: fixed(8, (d) => d.setFloat64(0, v, true)) };
  }
};
const key = (no: number, wire: number): number[] => varint(BigInt(no * 8 + wire));
const isZero = (v: any): boolean => v === false || v === 0n || Object.is(v, 0);

const runNumbers = async (c: Extract<Case, { kind: 'numbers' }>, t: Target): Promise<string[]> => {
  const { proto } = await t.lib('grpc');
  const items = c.items.slice(0, 10).map((x, i) => ({ ...x, v: valueOf(x.type, x.n), no: i + 1, name: `f${i}` }));
  const shape = Object.fromEntries(items.map((x) => {
    const make: any = { int32: proto.int32, int64: proto.int64, uint32: proto.uint32, uint64: proto.uint64, sint32: proto.sint32, sint64: proto.sint64, fixed32: proto.fixed32, fixed64: proto.fixed64, sfixed32: proto.sfixed32, sfixed64: proto.sfixed64, float: proto.float, double: proto.double, bool: proto.bool }[x.type];
    return [x.name, x.wrap === 'optional' ? proto.optional(make(x.no)) : x.wrap === 'repeated' ? proto.repeated(make(x.no)) : x.wrap === 'map' ? proto.map(x.no, proto.string(1), make(2)) : make(x.no)];
  }));
  const Msg = proto.message(shape, 'Numbers');
  const input = Object.fromEntries(items.map((x) => [x.name, x.wrap === 'repeated' ? [x.v, x.v] : x.wrap === 'map' ? { k: x.v } : x.v]));
  const back = Msg.decode(Msg.encode(input));
  for (const x of items) if (!same(back[x.name], input[x.name])) fail(`grpc: a ${x.type} comes back as another value`, { wrap: x.wrap, sent: show(input[x.name]), got: show(back[x.name]) });
  // Bytes as another library writes them: repeated numbers packed and one by one, zero left out unless it is optional
  for (const packed of [true, false]) {
    const bytes = items.flatMap((x): number[] => {
      const w = wireOf(x.type, x.v);
      if (x.wrap === 'repeated') return packed ? [...key(x.no, 2), ...varint(BigInt(w.bytes.length * 2)), ...w.bytes, ...w.bytes] : [...key(x.no, w.wire), ...w.bytes, ...key(x.no, w.wire), ...w.bytes];
      if (x.wrap === 'map') { const entry = [...key(1, 2), 1, 107, ...key(2, w.wire), ...w.bytes]; return [...key(x.no, 2), entry.length, ...entry]; }
      return x.wrap === 'plain' && isZero(x.v) ? [] : [...key(x.no, w.wire), ...w.bytes];
    });
    const got = Msg.decode(new Uint8Array(bytes));
    for (const x of items) if (!same(got[x.name], input[x.name])) fail(`grpc: a ${x.type} of another library is read as another value`, { wrap: x.wrap, packed, sent: show(input[x.name]), got: show(got[x.name]) });
    const single = items.length === 1 && items[0]!.wrap !== 'repeated' && items[0]!.wrap !== 'map';
    if (single && !same([...Msg.encode(input)], bytes)) fail(`grpc: a ${items[0]!.type} is written with other bytes than protobuf says`, { value: show(items[0]!.v), wrap: items[0]!.wrap, got: [...Msg.encode(input)], want: bytes });
  }
  const none = Msg.decode(new Uint8Array());
  for (const x of items) if (x.wrap === 'optional' ? none[x.name] !== undefined : x.wrap === 'plain' && !isZero(none[x.name])) fail('grpc: a missing number has another value', { type: x.type, wrap: x.wrap, got: show(none[x.name]) });
  return items.map((x) => `numbers:${x.type}:${x.wrap}`);
};

const runDepth = async (c: Extract<Case, { kind: 'depth' }>, t: Target): Promise<string[]> => {
  const { proto, DEFAULT_MAX_PROTO_DEPTH } = await t.lib('grpc');
  // 0 stands for no option
  const [levels, asked] = [clamp(c.levels, 0, 200), clamp(c.maxDepth, 0, 200)]; const maxDepth = asked || DEFAULT_MAX_PROTO_DEPTH;
  let Msg: any = proto.message({ n: proto.int32(1) }, 'L0'); let value: any = { n: 7 };
  for (let i = 1; i <= levels; i++) {
    const inner = proto.nested(1, Msg);
    Msg = proto.message({ in: c.shape === 'repeated' ? proto.repeated(inner) : c.shape === 'map' ? proto.map(1, proto.string(1), proto.nested(2, Msg)) : inner }, `L${i}`);
    value = { in: c.shape === 'repeated' ? [value] : c.shape === 'map' ? { k: value } : value };
  }
  const bytes = Msg.encode(value);
  let got: any; let error: any;
  try { got = asked ? Msg.decode(bytes, { maxDepth }) : Msg.decode(bytes); } catch (e) { error = e; }
  if ((error === undefined) !== (levels <= maxDepth)) fail('grpc: decode() does not keep to maxDepth', { levels, maxDepth, shape: c.shape, error: String(error) });
  if (!error) { let at = got; for (let i = 0; i < levels; i++) at = c.shape === 'repeated' ? at.in[0] : c.shape === 'map' ? at.in.k : at.in; if (at.n !== 7) fail('grpc: a nested value is lost', { levels, shape: c.shape }); }
  return [`depth:${c.shape}:${error === undefined}`];
};

const runFrames = async (c: Extract<Case, { kind: 'frames' }>, t: Target): Promise<string[]> => {
  const { createGrpcFrameDecoder, frameGrpcMessage } = await t.lib('grpc');
  const limit = clamp(c.limit, 1, 100_000);
  const frames = c.frames.slice(0, 10).map((f, i) => ({ packed: f.packed, data: new Uint8Array(clamp(f.size, 0, 70_000)).fill(i + 1) }));
  const wire = Buffer.concat(frames.map((f) => frameGrpcMessage(f.data, f.packed)));
  const got: Array<[number, number, boolean]> = [];
  const d = createGrpcFrameDecoder(limit, (p: Uint8Array, packed: boolean) => got.push([p[0] ?? 0, p.length, packed]), { allowCompressed: c.allowCompressed });
  // A cut-off frame and reset(): nothing of it may reach what comes next
  if (c.resetAt > 0) {
    const half = frameGrpcMessage(new Uint8Array(Math.min(limit, 50)).fill(99)).subarray(0, clamp(c.resetAt, 1, 4 + Math.min(limit, 50)));
    d.push(half);
    if (!d.hasIncomplete()) fail('grpc: hasIncomplete() does not see half a frame', { size: half.length });
    d.reset();
    if (d.hasIncomplete() || got.length > 0) fail('grpc: reset() keeps half a frame', { got });
  }
  const bad = frames.findIndex((f) => (f.packed && !c.allowCompressed) || f.data.length > limit);
  let error: any; let at = 0;
  const steps = c.cuts.map((n) => clamp(n, 1, 100_000));
  try { for (let i = 0; at < wire.length; i++) { const n = steps.length ? steps[i % steps.length]! : wire.length; d.push(new Uint8Array(wire.subarray(at, at + n))); at += n; if (i > 20_000) { d.push(new Uint8Array(wire.subarray(at))); break; } } } catch (e) { error = e; }
  if ((error !== undefined) !== (bad !== -1)) fail(bad === -1 ? 'grpc: the frame decoder refuses good frames' : 'grpc: the frame decoder takes a frame that is too long or compressed', { bad, error: String(error), limit, allowCompressed: c.allowCompressed });
  const want = (bad === -1 ? frames : frames.slice(0, bad)).map((f) => [f.data[0] ?? 0, f.data.length, f.packed]);
  if (!same(got, want)) fail('grpc: the frame decoder gives other messages', { got, want });
  if (d.hasIncomplete()) fail('grpc: the frame decoder keeps bytes after the last frame', { bad });
  return [`frames:${bad !== -1}:${c.allowCompressed}:${c.resetAt > 0}`];
};

const runHealth = async (c: Extract<Case, { kind: 'health' }>, t: Target): Promise<string[]> => {
  const { createGrpcHealth } = await t.lib('grpc');
  const [initialStatus, max] = [clamp(c.initialStatus, 0, 3), clamp(c.maxListServices, 1, 50)];
  const h = createGrpcHealth({ initialStatus, maxListServices: max });
  let now = new Map<string, number>([['', initialStatus]]); let saved: Map<string, number> | undefined;
  for (const s of c.steps.slice(0, 20)) {
    if (s.do === 'set') { h.setStatus(s.who, clamp(s.to, 0, 3)); if (!saved) now.set(s.who, clamp(s.to, 0, 3)); }
    else if (s.do === 'clear') { h.clearStatus(s.who); now.delete(s.who); saved?.delete(s.who); }
    else if (s.do === 'shutdown') { h.shutdown(); if (!saved) { saved = now; now = new Map([...now.keys()].map((k) => [k, 2])); } }
    else { h.resume(); if (saved) { now = saved; saved = undefined; } }
    for (const who of ['', 'a', 'b', s.who]) {
      if (h.getStatus(who) !== now.get(who)) fail('grpc: getStatus() of the health service is wrong', { who, got: h.getStatus(who), want: now.get(who), after: s });
      let got: any; try { got = h.methods.Check.handler({ service: who }, {}).status; } catch (e: any) { got = e.status === 5 ? undefined : e; }
      if (got !== now.get(who)) fail('grpc: Check() of the health service says something else than getStatus()', { who, got: String(got), want: now.get(who) });
    }
    if (h.getStatus() !== h.getStatus('')) fail('grpc: getStatus() without a name is not the server', {});
  }
  let list: any; try { list = h.methods.List.handler({}, {}).statuses; } catch (e: any) { list = e.status; }
  if (now.size > max ? list !== 8 : show(Object.keys(list).sort()) !== show([...now.keys()].sort())) fail('grpc: List() does not keep to maxListServices', { list, size: now.size, max });
  return [`health:${now.size > max}:${saved !== undefined}`];
};

const runStatus = async (c: Extract<Case, { kind: 'status' }>, t: Target): Promise<string[]> => {
  const { httpStatusToGrpcStatus, GrpcStatus } = await t.lib('grpc');
  const table: Record<number, string> = { 400: 'INVALID_ARGUMENT', 401: 'UNAUTHENTICATED', 403: 'PERMISSION_DENIED', 404: 'NOT_FOUND', 429: 'RESOURCE_EXHAUSTED', 501: 'UNIMPLEMENTED', 503: 'UNAVAILABLE', 504: 'DEADLINE_EXCEEDED' };
  for (const code of c.codes) {
    const s = httpStatusToGrpcStatus(code);
    if (!Object.values(GrpcStatus).includes(s) || s === GrpcStatus.OK || (table[code] && s !== GrpcStatus[table[code]!])) fail('grpc: httpStatusToGrpcStatus() gives a wrong code', { code, s });
  }
  return ['status'];
};

// ---- a gRPC server and its client --------------------------------------------------------------------------------------
const runGrpc = async (c: Extract<Case, { kind: 'grpc' }>, t: Target): Promise<string[]> => {
  const g = await t.lib('grpc'); const { BareJS } = await t.lib(); const S = g.GrpcStatus;
  try { g.assertGrpcRuntime(); } catch (e) {
    const v = isBun ? (globalThis as any).Bun.version.split('.').map(Number) : [];
    if (!isBun || v[0] > 1 || v[1] >= 5) fail('grpc: this runtime is refused', String(e));
    return ['skip:grpc'];
  }
  const Msg = g.proto.message({ num: g.proto.int32(1) }, 'Msg');
  const levels = clamp(c.levels, 1, 6); const maxDepth = clamp(c.maxDepth, 1, 10);
  let Deep: any = Msg; for (let i = 0; i < levels; i++) Deep = g.proto.message({ in: g.proto.nested(1, Deep) }, `D${i}`);
  const deepOf = (n: number): any => { let v: any = { num: n }; for (let i = 0; i < levels; i++) v = { in: v }; return v; };
  const ran = { Echo: 0, Wait: 0 }; const seen: any[] = []; let running = 0; let most = 0; const release: Array<() => void> = [];
  const svc = g.defineService('s.Svc', {
    Echo: { request: Msg, response: Msg, handler: (r: any, ctx: any) => { ran.Echo++; seen.push({ meta: ctx.metadata['x-meta'], state: ctx.state, user: ctx.user }); return r; } },
    Deep: { request: Msg, response: Deep, handler: (r: any) => deepOf(r.num) },
    Wait: { request: Msg, response: Msg, handler: async (r: any, ctx: any) => { ran.Wait++; running++; most = Math.max(most, running); await new Promise<void>((ok) => { release.push(ok); ctx.signal.addEventListener('abort', ok, { once: true }); }); running--; return r; } }
  });
  const tls = c.grpcTls === 'none' ? undefined : { key: certsOf().open.key, cert: certsOf().open.cert, ca: certsOf().open.cert };
  const order: string[] = [];
  const interceptors = c.interceptors.slice(0, 4).map((what, i) => async (ctx: any, next: any) => { order.push(`in${i}`); if (what === 'refuse') throw new g.GrpcError(S.PERMISSION_DENIED, 'no'); if (what === 'state') ctx.state[`k${i}`] = i; await next(); order.push(`out${i}`); });
  const [maxHeaderListPairs, maxConcurrentStreams] = [clamp(c.maxHeaderListPairs, 12, 500), clamp(c.maxConcurrentStreams, 1, 20)];
  const limits = { maxHeaderListPairs, maxConcurrentStreams, drainTimeoutMs: 200 };
  const shutdown = new AbortController();
  let port: number;
  const status = [400, 401, 403, 429, 500, 503].includes(c.refuseWith) ? c.refuseWith : 403;
  if (c.plugin) {
    const plugin = g.grpc({ port: 0, host: '127.0.0.1', services: [svc], reusePort: c.reusePort, tls, interceptors, ...limits });
    const app = new BareJS();
    if (c.authorize !== 'none') app.use((ctx: any, next: any) => { if (c.authorize === 'refuse') return new Response('no', { status }); if (c.authorize === 'throw') throw new Error('boom'); return next(); });
    app.use(plugin); await t.serve(app); port = plugin.port;
  } else {
    const authorize = c.authorize === 'none' ? undefined : (req: any) => { if (req.path === undefined || req.scheme !== (tls ? 'https' : 'http')) fail('grpc: authorize() gets another request', req); if (c.authorize === 'throw') throw new Error('boom'); return c.authorize === 'ok' ? { ok: true, user: 'bob', state: { from: 'gate' } } : { ok: false, status, message: 'no' }; };
    const server = g.createGrpcServer({ ...limits, authorize, shutdownSignal: () => shutdown.signal });
    for (const i of interceptors) server.use(i);
    server.service(svc.name, svc.methods);
    const handle = await server.listen(0, { host: '127.0.0.1', reusePort: c.reusePort, tls });
    t.cleanup(() => handle.stop(0)); port = handle.port;
  }
  const clientTls = c.grpcTls === 'none' ? undefined : c.grpcTls === 'skip' ? { rejectUnauthorized: false } : c.grpcTls === 'noCa' ? {} : { ca: certsOf().open.cert, cert: certsOf().open.cert, key: certsOf().open.key, servername: c.grpcTls === 'wrongName' ? 'other.test' : 'localhost' };
  const options: any = { tls: clientTls, maxDepth };
  const client = g.createGrpcClient(`${tls ? 'https' : 'http'}://127.0.0.1:${port}`, svc, options);
  t.cleanup(() => client.close(0));
  const codeOf = async (p: Promise<any>): Promise<{ code: number; value?: any; error?: string }> => p.then((value) => ({ code: 0, value }), (e) => ({ code: e instanceof g.GrpcError ? e.status : -1, error: String(e?.message ?? e) }));
  const meta = headerSafe(c.meta.toWellFormed()).replace(/[^\x21-\x7e]/g, '') || 'm';
  const num = clamp(c.num, 1, 2 ** 31 - 1);
  const call = { timeoutMs: 6000, metadata: { 'x-meta': meta } };
  const first = await codeOf(client.Echo({ num }, call));
  if (c.grpcTls === 'wrongName' || c.grpcTls === 'noCa') {
    if (first.code !== S.UNAVAILABLE || ran.Echo > 0) fail('grpc: the client talks to a server with a wrong certificate', { first, tls: c.grpcTls });
    return [`grpc:tls:${c.grpcTls}`];
  }
  const gate = c.authorize === 'refuse' ? g.httpStatusToGrpcStatus(status) : c.authorize === 'throw' ? 'any' : 0;
  if (gate !== 0) {
    if (first.code === 0 || (gate !== 'any' && first.code !== gate) || ran.Echo > 0 || /boom/.test(first.error ?? '')) fail('grpc: a call that the gate refuses gets through, or gets another code', { first, status, ran, plugin: c.plugin });
    if (order.length > 0) fail('grpc: an interceptor runs for a call that the gate refused', { order });
    return [`grpc:gate:${c.authorize}:${c.plugin}`];
  }
  const stopAt = c.interceptors.slice(0, 4).indexOf('refuse');
  const inner = stopAt === -1 ? interceptors.length : stopAt;
  const wantOrder = [...Array.from({ length: stopAt === -1 ? inner : inner + 1 }, (_, i) => `in${i}`), ...(stopAt === -1 ? Array.from({ length: inner }, (_, i) => `out${inner - 1 - i}`) : [])];
  if (!same(order, wantOrder)) fail('grpc: the interceptors run in another order', { order, wantOrder });
  if (stopAt !== -1) { if (first.code !== S.PERMISSION_DENIED || ran.Echo > 0) fail('grpc: a call that an interceptor refuses gets through', { first }); return ['grpc:interceptor']; }
  if (first.code !== 0 || first.value.num !== num) fail('grpc: a good call fails', { first, num });
  const state = { ...(c.authorize === 'ok' && !c.plugin ? { from: 'gate' } : {}), ...Object.fromEntries(c.interceptors.slice(0, 4).flatMap((x, i) => (x === 'state' ? [[`k${i}`, i]] : []))) };
  const got = seen[0];
  if (got.meta !== meta || Object.entries(state).some(([k, v]) => got.state[k] !== v) || (c.authorize === 'ok' && !c.plugin && got.user !== 'bob')) fail('grpc: metadata, state or user do not arrive', { got, meta, state });
  const deep = await codeOf(client.Deep({ num }, call));
  if ((deep.code === 0) !== (levels <= maxDepth)) fail('grpc: the client does not keep to maxDepth', { deep, levels, maxDepth });
  // About 8 pairs come from the client itself
  const pairs = clamp(c.pairs, 0, 300);
  const many = await codeOf(client.Echo({ num }, { ...call, metadata: Object.fromEntries(Array.from({ length: pairs }, (_, i) => [`x-${i}`, '1'])) }));
  if (pairs > maxHeaderListPairs ? many.code === 0 : pairs + 12 <= maxHeaderListPairs && many.code !== 0) fail('grpc: the server does not keep to maxHeaderListPairs', { pairs, maxHeaderListPairs, many });
  const calls = clamp(c.calls, 1, 30);
  const other = g.createGrpcClient(`${tls ? 'https' : 'http'}://127.0.0.1:${port}`, svc, options); t.cleanup(() => other.close(0));
  const stop = new AbortController();
  const all = Array.from({ length: calls }, () => codeOf(other.Wait({ num }, { timeoutMs: 6000, signal: stop.signal })));
  for (let i = 0; i < 100 && running < Math.min(calls, maxConcurrentStreams); i++) await sleep(5);
  await sleep(5);
  if (most > maxConcurrentStreams) fail('grpc: more calls run on a connection than maxConcurrentStreams', { most, maxConcurrentStreams });
  if (c.stopNow) stop.abort();
  const pump = setInterval(() => { for (const r of release.splice(0)) r(); }, 2); t.cleanup(() => clearInterval(pump));
  const ends = await Promise.all(all);
  if (c.stopNow ? ends.some((e) => e.code !== S.CANCELLED) : ends.some((e) => e.code !== 0)) fail(c.stopNow ? 'grpc: a call that is stopped by its signal ends with another code' : 'grpc: calls over maxConcurrentStreams fail instead of waiting', { codes: ends.map((e) => e.code), calls, maxConcurrentStreams, error: ends.find((e) => e.error)?.error });
  const timeoutMs = clamp(c.timeoutMs, 1, 40); clearInterval(pump);
  const late = await codeOf(other.Wait({ num }, { timeoutMs }));
  if (late.code !== S.DEADLINE_EXCEEDED) fail('grpc: timeoutMs of a call does not end it', { late, timeoutMs });
  return [`grpc:ok:${c.plugin}:${c.grpcTls}:${c.authorize}:${calls > maxConcurrentStreams}`];
};

// ---- listen() ------------------------------------------------------------------------------------------------------------
const start = async (t: Target, app: any, options: any, way: TlsWay): Promise<number | undefined> => {
  try { return await t.serve(app, options); } catch (e) { if (way === 'wrong' || way === 'half') return undefined; throw e; }
};
const runListen = async (c: Extract<Case, { kind: 'listen' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const app = new BareJS();
  const limit = clamp(c.wsMaxPayloadLength, 1, 200_000); const maxRequestBodySize = clamp(c.maxRequestBodySize, 1, 1e6);
  const got: number[] = []; let closed = 0;
  app.get('/', (ctx: any) => ctx.ip); app.post('/', async (ctx: any) => String((await ctx.rawText()).length));
  app.ws('/ws', { message: (ws: any, m: any) => { got.push(m.length); ws.send(String(m.length)); }, close: () => { closed++; } });
  const secure = c.tls !== 'none';
  const port = await start(t, app, { tls: tlsOf(c.tls), wsMaxPayloadLength: limit, idleTimeout: clamp(c.idleTimeout, 5, 100), trustProxy: c.trustProxy, maxRequestBodySize, ...(isBun && secure && c.http3 ? { http3: true } : {}) }, c.tls);
  if (c.tls === 'wrong' || c.tls === 'half') {
    const plain = port === undefined ? undefined : await request(port, false).catch(() => undefined);
    if (plain) fail('servers: a broken TLS setup starts a server that speaks plain HTTP', { tls: c.tls, plain });
    return [`listen:${c.tls}`];
  }
  const ip = await request(port!, secure, { headers: { 'x-forwarded-for': '9.9.9.9' } });
  if (ip.status !== 200 || ip.body.replace('::ffff:', '') !== (c.trustProxy ? '9.9.9.9' : '127.0.0.1')) fail('servers: listen() does not keep to trustProxy', { ip, trustProxy: c.trustProxy, tls: c.tls });
  if (secure && await request(port!, false).then((r) => r.status < 400, () => false)) fail('servers: a TLS server answers plain HTTP', { tls: c.tls });
  const size = clamp(c.send, 0, 60_000) || 1;
  const post = await request(port!, secure, { body: Buffer.alloc(size, 'x') }).catch(() => ({ status: 413, body: '' }));
  if (size <= maxRequestBodySize ? post.status !== 200 || post.body !== String(size) : post.status !== 413) fail('servers: listen() does not keep to maxRequestBodySize', { size, maxRequestBodySize, post });
  if (secure) return [`listen:tls:${c.tls}`];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`); t.cleanup(() => ws.close());
  let answers = 0; let ended = false; ws.onmessage = () => { answers++; }; ws.onclose = () => { ended = true; };
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Error('ws: cannot connect')); });
  ws.onerror = null;
  for (const m of c.msgs.slice(0, 5)) {
    const n = clamp(m, 0, 210_000); const before = answers;
    ws.send('x'.repeat(n));
    for (let i = 0; i < 600 && answers === before && !ended; i++) await sleep(3);
    if (n > limit) { if (got.includes(n) || !ended) fail('servers: a WebSocket message over wsMaxPayloadLength is taken', { n, limit, ended }); return ['listen:ws:refused']; }
    if (ended || got.at(-1) !== n) fail('servers: a WebSocket message under wsMaxPayloadLength is refused', { n, limit, ended });
  }
  return [`listen:ws:${c.msgs.length}`];
};

/** Bun closes a silent connection after `idleTimeout`; one that is in use stays. */
const runIdle = async (c: Extract<Case, { kind: 'idle' }>, t: Target): Promise<string[]> => {
  if (!isBun) return ['skip:idle'];
  const { BareJS } = await t.lib();
  const app = new BareJS(); app.get('/', () => 'ok');
  const seconds = clamp(c.idleTimeout, 1, 2);
  const port = await t.serve(app, { idleTimeout: seconds });
  const s = net.connect(port, '127.0.0.1'); t.cleanup(() => s.destroy());
  let out = ''; let end = 0; s.on('data', (d) => { out += d; }); s.on('close', () => { end = Date.now(); }); s.on('error', () => {});
  s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
  for (let i = 0; i < 100 && !out.includes('ok'); i++) await sleep(5);
  const from = Date.now();
  while (!end && Date.now() - from < seconds * 1000 + 9000) await sleep(50);
  if (!out.startsWith('HTTP/1.1 200') || !end) fail('servers: idleTimeout does not close a silent connection', { out: out.slice(0, 100), seconds });
  return ['idle'];
};

const runCluster = async (c: Extract<Case, { kind: 'cluster' }>, t: Target): Promise<string[]> => {
  if (isDeno || c.tls === 'wrong' || c.tls === 'half') return ['skip:cluster'];
  const probe = net.createServer().listen(0, '127.0.0.1'); await new Promise((r) => probe.once('listening', r));
  const port = (probe.address() as net.AddressInfo).port; await new Promise((r) => probe.close(r));
  const dir = mkdtempSync(join(tmpdir(), 'bare-fuzz-cl-')); t.cleanup(() => rmSync(dir, { recursive: true, force: true }));
  const workers = clamp(c.workers, 1, 2); const max = clamp(c.maxRequestBodySize, 100, 100_000); const drainTimeoutMs = clamp(c.drainTimeoutMs, 50, 500);
  const tls = c.tls === 'bytes' ? tlsOf('text') : tlsOf(c.tls);
  writeFileSync(join(dir, 'app.mjs'), `const M = await import(${JSON.stringify(`file://${t.root}/dist/${isBun ? 'index' : 'node'}.js`)});
setTimeout(() => process.kill(process.pid, 'SIGKILL'), 40000).unref();
const app = new M.BareJS();
app.get('/', (c) => c.ip); app.get('/slow', () => new Promise(() => {})); app.post('/', async (c) => String((await c.rawText()).length));
const h = await app.listenCluster(${port}, ${workers}, '127.0.0.1', ${JSON.stringify({ tls, maxRequestBodySize: max, trustProxy: c.trustProxy, engine: 'http', drainTimeoutMs })});
process.stdout.write('UP\\n');
process.on('SIGUSR2', async () => { await h.stop(); process.stdout.write('STOPPED\\n'); process.exit(0); });`);
  const p = spawn(process.execPath, [join(dir, 'app.mjs')], { env: { ...process.env, NODE_ENV: 'production', NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  const gone = new Promise<void>((r) => p.on('exit', () => r())); t.cleanup(async () => { p.kill('SIGTERM'); await Promise.race([gone, sleep(700)]); p.kill('SIGKILL'); });
  const secure = tls !== undefined;
  let first: any; for (const end = Date.now() + 9000; !first && Date.now() < end && p.exitCode === null;) { first = await request(port, secure, { headers: { 'x-forwarded-for': '9.9.9.9' } }).catch(() => undefined); if (!first) await sleep(40); }
  if (!first) fail('servers: listenCluster() does not answer', { out: out.slice(0, 1500), tls: c.tls, workers });
  if (first.body.replace('::ffff:', '') !== (c.trustProxy ? '9.9.9.9' : '127.0.0.1')) fail('servers: listenCluster() does not keep to trustProxy', { first, trustProxy: c.trustProxy });
  const post = (n: number) => request(port, secure, { body: Buffer.alloc(n, 'x') }).catch(() => ({ status: 413, body: '' }));
  const [small, big] = [await post(max), await post(max + 1)];
  if (small.status !== 200 || big.status !== 413) fail('servers: listenCluster() does not keep to maxRequestBodySize', { max, small: small.status, big: big.status });
  for (let i = 0; i < 100 && !out.includes('UP'); i++) await sleep(20);
  void request(port, secure, { path: '/slow' }).catch(() => {}); await sleep(30);
  const at = Date.now(); p.kill('SIGUSR2');
  while (!out.includes('STOPPED') && Date.now() - at < drainTimeoutMs + 5000) await sleep(10);
  if (!out.includes('STOPPED')) fail('servers: stop() of a cluster waits longer than drainTimeoutMs', { drainTimeoutMs, waited: Date.now() - at, out: out.slice(0, 800) });
  return [`cluster:${c.tls}:${workers}`];
};

const RUN: Record<Case['kind'], (c: any, t: Target) => Promise<string[]>> = { numbers: runNumbers, depth: runDepth, frames: runFrames, health: runHealth, status: runStatus, grpc: runGrpc, listen: runListen, idle: runIdle, cluster: runCluster };
const listOf = <T>(r: Rng, min: number, max: number, make: () => T): T[] => Array.from({ length: r.int(min, max) }, make);
const TLS: TlsWay[] = ['none', 'text', 'bytes', 'paths', 'files', 'locked', 'wrong', 'half'];
const EDGES = ['0', '-0', '1', '-1', '127', '128', '2147483647', '-2147483648', '4294967295', '2147483648', '9007199254740993', '-9007199254740993', '9223372036854775807', '-9223372036854775808', '18446744073709551615', '1.5', '3.4028234663852886e38', '1e39', '5e-324', 'NaN', 'Infinity', '-Infinity'];
const gens: Record<Case['kind'], (r: Rng) => Case> = {
  numbers: (r) => ({ kind: 'numbers', items: listOf(r, 1, 6, () => ({ type: r.pick(NUMBERS), n: r.bool(0.7) ? r.pick(EDGES) : String(r.int(-1e9, 1e9)), wrap: r.pick(['plain', 'plain', 'optional', 'repeated', 'map'] as const) })) }),
  depth: (r) => ({ kind: 'depth', levels: r.pick([0, 1, 2, 5, 31, 32, 33, 63, 64, 65, 99, 100, 101]), maxDepth: r.pick([0, 1, 2, 5, 32]), shape: r.pick(['nested', 'repeated', 'map'] as const) }),
  frames: (r) => ({ kind: 'frames', allowCompressed: r.bool(), frames: listOf(r, 0, 5, () => ({ size: r.pick([0, 1, 50, 1000, 66_000]), packed: r.bool(0.25) })), cuts: listOf(r, 0, 3, () => r.pick([1, 4, 5, 6, 100, 65_536])), resetAt: r.pick([0, 0, 1, 5, 20]), limit: r.pick([49, 50, 1000, 100_000]) }),
  health: (r) => ({ kind: 'health', initialStatus: r.int(0, 3), maxListServices: r.pick([1, 2, 3, 50]), steps: listOf(r, 1, 8, () => ({ do: r.pick(['set', 'set', 'clear', 'shutdown', 'resume'] as const), who: r.pick(['', 'a', 'b', 'ລາວ']), to: r.int(0, 3) })) }),
  status: (r) => ({ kind: 'status', codes: listOf(r, 1, 20, () => r.int(300, 599)) }),
  grpc: (r) => ({ kind: 'grpc', plugin: r.bool(), grpcTls: r.pick(['none', 'none', 'ca', 'skip', 'wrongName', 'noCa'] as const), reusePort: r.bool(), authorize: r.pick(['none', 'ok', 'ok', 'refuse', 'throw'] as const), refuseWith: r.pick([400, 401, 403, 429, 500, 503]), interceptors: listOf(r, 0, 3, () => r.pick(['pass', 'state', 'pass', 'state', 'refuse'] as const)), meta: r.bool() ? 'm' : text(r), pairs: r.pick([0, 5, 60, 130, 200]), maxHeaderListPairs: r.pick([20, 64, 128, 256]), maxConcurrentStreams: r.pick([1, 2, 5, 20]), calls: r.pick([1, 3, 8, 25]), num: r.int(1, 1e6), stopNow: r.bool(), levels: r.int(1, 5), maxDepth: r.int(1, 6), timeoutMs: r.int(1, 30) }),
  listen: (r) => ({ kind: 'listen', tls: r.bool() ? 'none' : r.pick(TLS), wsMaxPayloadLength: r.pick([1, 100, 125, 126, 1000, 65_535, 65_536, 200_000]), msgs: listOf(r, 1, 4, () => r.pick([0, 1, 99, 100, 101, 125, 126, 127, 1000, 1001, 65_535, 65_536, 200_001])), http3: r.bool(), idleTimeout: r.pick([5, 30]), maxRequestBodySize: r.pick([1, 100, 1000, 1e6]), send: r.pick([1, 100, 101, 1000, 1001, 50_000]), trustProxy: r.bool() }),
  idle: (r) => ({ kind: 'idle', idleTimeout: r.int(1, 2) }),
  cluster: (r) => ({ kind: 'cluster', tls: r.pick(TLS.slice(0, 6)), workers: r.int(1, 2), maxRequestBodySize: r.pick([100, 1000, 50_000]), trustProxy: r.bool(), drainTimeoutMs: r.pick([50, 200, 500]) })
};
const KINDS = Object.keys(gens) as Array<Case['kind']>;
/** Always the same choices, so that seeds stay the same. */
const steady = (n: number): Rng => { let s = n * 7919 + 1; const next = () => { s = (s * 48271) % 2147483647; return s / 2147483647; }; const r: any = { int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)), bool: (p = 0.5) => next() < p, pick: (l: any[]) => l[Math.floor(next() * l.length)], string: (k: number) => 'abcdefgh'.slice(0, k) }; return r; };

const area: Area<Case> = {
  id: 31, name: 'servers', title: 'Options of listen(), listenCluster(), TLS and gRPC', engines: ['bun', 'http'], timeoutMs: 25_000,
  free: ['n', 'levels', 'maxDepth', 'size', 'cuts', 'resetAt', 'limit', 'maxListServices', 'who', 'codes', 'meta', 'pairs', 'maxHeaderListPairs', 'maxConcurrentStreams', 'calls', 'num', 'timeoutMs', 'wsMaxPayloadLength', 'msgs', 'maxRequestBodySize', 'send'],
  seeds: [
    ...KINDS.flatMap((kind, i) => (kind === 'idle' || kind === 'cluster' ? [0] : [0, 1, 2, 3]).map((n) => gens[kind](steady(i * 31 + n + 1)))),
    ...(['text', 'bytes', 'paths', 'files', 'locked', 'wrong', 'half'] as const).map((tls): Case => ({ ...gens.listen(steady(3)), kind: 'listen', tls } as Case)),
    { kind: 'cluster', tls: 'files', workers: 2, maxRequestBodySize: 1000, trustProxy: true, drainTimeoutMs: 200 }
  ],
  // A cluster or an idle connection takes a second or more, so they are rare
  gen: (r: Rng): Case => gens[r.bool(0.005) ? r.pick(['idle', 'cluster'] as const) : r.pick(['numbers', 'depth', 'frames', 'health', 'status', 'grpc', 'grpc', 'listen', 'listen'] as const)](r),
  async run(c, t) {
    try { return await RUN[c.kind](c, t); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail(`servers: a call fails (${c.kind})`, `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
