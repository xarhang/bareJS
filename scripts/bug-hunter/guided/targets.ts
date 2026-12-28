import { createHmac } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { BareJS, bareAuth, basicAuth, compress, cors, csrf, etag, staticFile } from '../../../src';
import { BareEdge, bareAuth as edgeAuth } from '../../../src/edge';
import { GrpcError, createGrpcFrameDecoder, frameGrpcMessage, proto } from '../../../src/grpc';
import { compileNativeCheck } from '../../../src/security/native-schema';

/**
 * Readers of data from outside, for the coverage-guided fuzzer: it keeps an input that reaches new lines, and changes
 * it further. Each target throws when a rule is broken. run.ts bundles this file and starts Jazzer.js.
 */

const SECRET = 'a-secret-that-is-long-enough-for-hs256';
const fail = (what: string, ...details: unknown[]): never => {
  throw new Error(`${what} ${details.map((d) => { try { return JSON.stringify(d); } catch { return String(d); } }).join(' | ').slice(0, 2000)}`);
};
const same = (what: string, a: unknown, b: unknown, ...more: unknown[]) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) fail(what, a, b, ...more);
};
const clean = () => {
  for (const o of [Object.prototype, Array.prototype, Function.prototype]) for (const k in o) { delete (o as any)[k]; fail('a prototype got a property', k); }
};
/** A server error is a bug here: no handler below throws. */
const answer = async (what: string, res: Response | Promise<Response>, ...details: unknown[]) => {
  const r = await res;
  if (r.status >= 500) fail(`${what}: status ${r.status}`, await r.text(), ...details);
  return r;
};
const latin = (b: Uint8Array) => Buffer.from(b).toString('latin1');
/** `undefined` when a client cannot send such a header, or such an address. */
const requestOf = (url: string, init?: RequestInit): Request | undefined => {
  try { return new Request(url, init); } catch { return undefined; }
};

// --- protobuf ---------------------------------------------------------------
const Inner = proto.message({ id: proto.int64(1), tags: proto.repeated(proto.string(2)), raw: proto.bytes(3) }, 'Inner');
const All = proto.message({
  a: proto.int32(1), b: proto.string(2), c: proto.bool(3), d: proto.double(4), e: proto.float(5), f: proto.uint64(6), g: proto.sint32(7), h: proto.fixed32(8),
  i: proto.nested(9, Inner), j: proto.repeated(proto.int32(10)), k: proto.map(11, proto.string(1), proto.int32(2)), l: proto.bytes(12)
}, 'All');

const UNKNOWN = ['a006ff01', 'a1060102030405060708', 'a20603616263', 'a50601020304'].map((hex) => Buffer.from(hex, 'hex'));
const text = (value: unknown) => JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? `${v}n` : v));

const decodeAll = (bytes: Uint8Array): any => {
  try { return All.decode(bytes); } catch (e) { if (/^\[BareJS gRPC\]|not valid for encoding utf-8/.test((e as Error).message)) return undefined; throw e; }
};
export const protobuf = (data: Buffer): void => {
  const before = Buffer.from(data);
  const value = decodeAll(data);
  if (!before.equals(data)) fail('decode() changed its input');
  clean();
  if (value === undefined) return;
  // A field that the message does not have is passed over, whatever its type
  for (const extra of UNKNOWN) same('an unknown field changes the message', text(value), text(All.decode(Buffer.concat([extra, data]))), extra.toString('hex'));
  const once = All.encode(value);
  const twice = All.encode(All.decode(once));
  if (!Buffer.from(once).equals(Buffer.from(twice))) fail('encode(decode()) is not stable', Buffer.from(once).toString('hex'), Buffer.from(twice).toString('hex'));
};

export const frames = (data: Buffer): void => {
  if (data.length < 2) return;
  const step = 1 + (data[0]! % 7);
  const body = data.subarray(1);
  const read = (cuts: number): unknown[] => {
    const out: unknown[] = [];
    try {
      const decoder = createGrpcFrameDecoder(64, (p) => out.push(latin(p)));
      for (let i = 0; i < body.length; i += cuts) decoder.push(body.subarray(i, i + cuts));
      (decoder as any).end?.();
    } catch (e) { if (!(e instanceof GrpcError)) throw e; out.push(['error', e.status, e.message]); }
    return out;
  };
  same('frames differ when they arrive in pieces', read(body.length), read(step), step);
  const framed = Buffer.from(frameGrpcMessage(body.subarray(0, 64)));
  const got: string[] = [];
  createGrpcFrameDecoder(64, (p) => got.push(latin(p))).push(framed);
  same('a frame does not come back', got, [latin(body.subarray(0, 64))]);
};

// --- bodies -----------------------------------------------------------------
const pieces = (b: Uint8Array, n: number): ReadableStream<Uint8Array> => {
  let at = 0;
  return new ReadableStream({ pull(c) { if (at >= b.length) c.close(); else { c.enqueue(new Uint8Array(b.subarray(at, at + n))); at += n; } } });
};
const uploads = new BareJS();
const fileText = async (f: File) => [f.name, f.type, latin(new Uint8Array(await f.arrayBuffer()))];
uploads.post('/upload', async (ctx: any) => {
  const { fields, files } = await ctx.upload({ maxFileSize: 1000 });
  const out: unknown[] = [Object.entries(fields)];
  for (const f of files) out.push([f.fieldName, ...(await fileText(f.file))]);
  return ctx.json(out);
});
uploads.post('/stream', async (ctx: any) => {
  const out: unknown[] = [];
  for await (const part of ctx.uploadStream({ maxFileSize: 1000, maxFieldSize: 1000 })) {
    out.push([part.name, part.filename, part.value ?? (part.stream ? latin(new Uint8Array(await new Response(part.stream).arrayBuffer())) : null)]);
  }
  return ctx.json(out);
});
export const multipart = async (data: Buffer): Promise<void> => {
  if (data.length < 2) return;
  const step = 1 + (data[0]! % 40);
  // `~` stands for the boundary, so that the fuzzer does not have to guess it
  const body = Buffer.from(latin(data.subarray(1)).replaceAll('~', '--XX').replaceAll('\n', '\r\n'), 'latin1');
  const send = async (path: string, stream: boolean) => {
    const r = await answer(path, uploads.fetch(new Request(`http://x${path}`, { method: 'POST', body: stream ? pieces(body, step) : body, duplex: 'half', headers: { 'content-type': 'multipart/form-data; boundary=XX' } } as any)), latin(body));
    return [r.status, r.status === 200 ? await r.json() : null];
  };
  for (const path of ['/upload', '/stream']) {
    const whole = await send(path, false);
    const cut = await send(path, true);
    // A file that is too large and also has no end: in one piece the missing end is seen first, in small ones the size
    if (path === '/stream' && whole[0] === 400 && cut[0] === 413) continue;
    same(`${path} differs in pieces of ${step}`, whole, cut, latin(body));
  }
  clean();
};

const shape = Type.Object({
  id: Type.Integer({ minimum: 0, maximum: 1e6, multipleOf: 3 }), name: Type.String({ minLength: 1, maxLength: 5 }), n: Type.Optional(Type.Number({ exclusiveMinimum: -5.5 })),
  tags: Type.Optional(Type.Array(Type.Union([Type.String({ pattern: '^[a-c]+$' }), Type.Null(), Type.Literal(7)]), { minItems: 1, maxItems: 3, uniqueItems: true })),
  map: Type.Optional(Type.Record(Type.String(), Type.Boolean())), tuple: Type.Optional(Type.Tuple([Type.Number(), Type.String()])), deep: Type.Optional(Type.Object({ a: Type.Boolean() }, { additionalProperties: false }))
});
const own = compileNativeCheck(JSON.parse(JSON.stringify(shape)));
const typed = new BareJS();
typed.post('/', { body: shape }, (ctx: any) => ctx.json(ctx.body));
const typedEdge = new BareEdge();
typedEdge.post('/', { body: JSON.parse(JSON.stringify(shape)) }, (ctx: any) => ctx.json(ctx.body));
export const schema = async (data: Buffer): Promise<void> => {
  const post = () => new Request('http://x/', { method: 'POST', body: new Uint8Array(data), headers: { 'content-type': 'application/json' } });
  const a = await answer('schema', typed.fetch(post()), latin(data));
  const b = await answer('schema on edge', typedEdge.fetch(post()), latin(data));
  same('barejs and barejs/edge judge a body differently', a.status, b.status, latin(data));
  clean();
  if (a.status === 200) same('and read it differently', await a.json(), await b.json(), latin(data));
  let value: unknown;
  try { value = JSON.parse(data.toString()); } catch { if (a.status < 400) fail('a body that is not JSON passed', latin(data)); return; }
  if (/__proto__|constructor|prototype/.test(JSON.stringify(value))) return;
  same('the checker of BareJS and TypeBox differ', own(value).ok, Value.Check(shape, value), value);
  same('the route and TypeBox differ', a.status === 200, Value.Check(shape, value), value);
};

// --- heads of requests ------------------------------------------------------
const read = (ctx: any) => ctx.json([{ ...ctx.params }, { ...ctx.query }, ctx.queryAll('a')]);
const urls = [new BareJS(), new BareEdge()] as any[];
for (const app of urls) app.get('/', read).get('/a/:id', read).get('/a/:id/b', read).get('/a/x', read).get('/w/*', read).get('/:one/:two', read);
export const url = async (data: Buffer): Promise<void> => {
  // No client sends what stands behind `#`
  const text = latin(data).replaceAll('#', '');
  const make = () => requestOf(`http://x/${text}`);
  if (make() === undefined) return;
  // A damaged name or value stays as it was sent on `barejs` only
  for (const pair of text.split('?').slice(1).join('?').split('&')) { try { pair.split('=').forEach(decodeURIComponent); } catch { return; } }
  const [a, b] = await Promise.all(urls.map((app) => answer('url', app.fetch(make()), text)));
  same('barejs and barejs/edge route differently', a!.status, b!.status, text);
  if (a!.status === 200) same('and read other parameters', await a!.json(), await b!.json(), text);
  clean();
};

const cookies = [new BareJS(), new BareEdge()] as any[];
for (const app of cookies) app.get('/', async (ctx: any) => ctx.json([{ ...ctx.cookies }, await ctx.getSignedCookie('s', SECRET)]));
export const cookie = async (data: Buffer): Promise<void> => {
  const make = () => requestOf('http://x/', { headers: { cookie: latin(data) } });
  if (make() === undefined) return;
  const [a, b] = await Promise.all(cookies.map(async (app) => (await answer('cookie', app.fetch(make()), latin(data))).json()));
  same('cookies differ', a, b, latin(data));
  if ((a as any)[1] !== null) fail('a signature was guessed', latin(data));
  clean();
};

const tokens = [new BareJS(), new BareEdge()] as any[];
tokens[0].get('/', bareAuth(SECRET), (ctx: any) => ctx.json({ sub: ctx.get('user')?.sub ?? null }));
tokens[1].get('/', edgeAuth(SECRET), (ctx: any) => ctx.json({ sub: ctx.get('user')?.sub ?? null }));
export const jwt = async (data: Buffer): Promise<void> => {
  if (data.length < 1) return;
  const signed = (data[0]! & 1) === 1;
  let token = latin(data.subarray(1));
  let head: any;
  let claims: any;
  if (signed) {
    // A correct signature over a header and claims of the fuzzer, split at the first line break
    const at = data.indexOf(10);
    const [h, c] = at === -1 ? [Buffer.from('{"alg":"HS256"}'), data.subarray(1)] : [data.subarray(1, at), data.subarray(at + 1)];
    try { head = JSON.parse(h.toString()); } catch {}
    try { claims = JSON.parse(c.toString()); } catch {}
    const text = `${h.toString('base64url')}.${c.toString('base64url')}`;
    token = `${text}.${createHmac('sha256', SECRET).update(text).digest('base64url')}`;
  }
  const make = () => requestOf('http://x/', { headers: { authorization: `Bearer ${token}` } });
  if (make() === undefined) return;
  const [a, b] = await Promise.all(tokens.map((app) => answer('jwt', app.fetch(make()), token)));
  same('bareAuth() differs', a!.status, b!.status, token);
  clean();
  if (a!.status !== 200) return;
  if (!signed) fail('a token was forged', token);
  if (head?.alg !== 'HS256' || typeof claims !== 'object' || claims === null || Array.isArray(claims)) fail('an odd token passed', token);
  if (claims.exp !== undefined && !(typeof claims.exp === 'number' && claims.exp * 1000 > Date.now() - 1000)) fail('an expired token passed', claims);
  if (claims.nbf !== undefined && !(typeof claims.nbf === 'number' && claims.nbf * 1000 <= Date.now() + 1000)) fail('a token passed before its time', claims);
};

/** By the first letter of a line: `d` is the first one, `w` the last. */
const NAMES = ['accept-encoding', 'if-none-match', 'range', 'if-range', 'if-modified-since', 'origin', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded', 'authorization', 'content-type', 'x-request-id', 'access-control-request-method', 'access-control-request-headers', 'sec-fetch-site', 'accept', 'host', 'content-length', 'cookie'];
const heads = new BareJS({ trustProxy: true } as any);
heads.use(cors({ origin: ['http://a.test'], credentials: true }));
heads.use(csrf());
heads.get('/file/*', staticFile(process.env.GUIDED_ROOT ?? '.', { precompressed: true } as any));
heads.get('/text', compress(), etag(), (ctx: any) => { void ctx.ip; void ctx.requestId; return ctx.text('hello '.repeat(400)); });
heads.get('/basic', basicAuth({ user: 'u', pass: 'the-password' }), (ctx: any) => ctx.text('in'));
heads.all('/any', (ctx: any) => ctx.text('x'));
export const headers = async (data: Buffer): Promise<void> => {
  if (data.length < 2) return;
  const h: Record<string, string> = {};
  const lines = latin(data.subarray(1)).split('\n');
  for (const line of lines) if (line) h[NAMES[line.charCodeAt(0) % NAMES.length]!] = line.slice(1);
  const path = ['/file/package.json', '/text', '/basic', '/any'][data[0]! % 4]!;
  const method = data[0]! >= 200 ? 'OPTIONS' : data[0]! >= 150 && path === '/any' ? 'POST' : 'GET';
  const req = requestOf(`http://x${path}`, { method, headers: h });
  if (req === undefined) return;
  const res = await answer('headers', heads.fetch(req), method, path, h);
  const body = new Uint8Array(await res.arrayBuffer());
  if (res.status === 404) fail('nothing there', path, h);
  if (res.status === 200 && path === '/basic' && method === 'GET' && Buffer.from(h.authorization?.replace(/^basic +/i, '') ?? '', 'base64').toString() !== 'u:the-password') fail('basicAuth() let in', h);
  const allowed = res.headers.get('access-control-allow-origin');
  if (allowed !== null && allowed !== 'http://a.test') fail('cors() allowed', allowed, h);
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') ?? '');
  if (res.status === 206 && (!range || Number(range[2]) - Number(range[1]) + 1 !== body.length)) fail('a range has another length', res.headers.get('content-range'), body.length, h);
  clean();
};
