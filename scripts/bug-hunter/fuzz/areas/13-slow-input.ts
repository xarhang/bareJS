/** Input of a client that is small to send but expensive to read: the cost must grow with the size, not faster. */
import type { Rng } from '../../prng.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import module from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fail, sleep, type Area, type Target } from '../core.ts';
import { headerSafe, wsFrame, wsHandshake } from '../net.ts';

/** The input is `prefix`, `unit` many times, `tail` as many times, `suffix`. `«i»` is replaced by a number that counts up. */
interface Case { target: string; edge: boolean; prefix: string; unit: string; tail: string; suffix: string; size: number; chunk: number }

type Job = () => unknown;
interface Kind {
  /** Largest input that is measured. For headers this is what common servers accept in total. */
  max: number;
  /** CPU nanoseconds per byte that are always fine. */
  rate?: number;
  /** What the runtime itself needs for this input. Up to 4 times as much is fine. */
  base?(input: string): void;
  /** Longest time the event loop may stand still, in ms of CPU. */
  block?: number;
  engines?: string[];
  dict: string[];
  /** Prefix, suffix and tail that make the input reach the inner parts of a parser. */
  wrap?: Array<[string, string, string?]>;
  /** Whole elements, used as the repeated part half of the time. */
  units?: string[];
  chunks?: boolean;
  /** Everything that must not be measured happens here; the returned job is measured. */
  prepare(input: string, c: Case, t: Target): Promise<Job> | Job;
}

const cpu = (): number => { const u = ((process as any).threadCpuUsage ?? process.cpuUsage).call(process); return (u.user + u.system) / 1000; };
const enc = new TextEncoder();

/**
 * On node:http the app uses the package `ws` if it is installed (here it is), otherwise its own frame parser.
 * This is a second copy of the build that cannot find `ws`, so that the own parser is tested too.
 */
let hooked = false;
export const libWithoutWs = (t: Target): Promise<any> => {
  if (t.engine !== 'http' || typeof (module as any).registerHooks !== 'function') return t.lib();
  if (!hooked) {
    hooked = true;
    (module as any).registerHooks({
      resolve(name: string, context: any, next: any) {
        if (name === 'ws' && context.parentURL?.endsWith('?own-ws')) throw Object.assign(new Error('not installed'), { code: 'ERR_MODULE_NOT_FOUND' });
        return next(name, context);
      }
    });
  }
  return import(`${t.root}/dist/node.js?own-ws`);
};
const build = (c: Case, size: number): string => {
  const one = c.unit.length + c.tail.length;
  const n = one === 0 ? 0 : Math.max(1, Math.floor((size - c.prefix.length - c.suffix.length) / one));
  const many = (s: string) => {
    if (!s.includes('«i»')) return s.repeat(n);
    let out = '';
    for (let i = 0; i < n; i++) out += s.replaceAll('«i»', String(i));
    return out;
  };
  return c.prefix + many(c.unit) + many(c.tail) + c.suffix;
};
/** At most 8,000 pieces: more only measures the stream itself. */
const pieces = (input: string | Uint8Array, chunk: number): Uint8Array[] => {
  const b = typeof input === 'string' ? enc.encode(input) : input;
  const step = Math.max(1, chunk, Math.ceil(b.length / 8000));
  const out: Uint8Array[] = [];
  for (let i = 0; i < b.length; i += step) out.push(b.slice(i, i + step));
  return out;
};
const streamOf = (list: Uint8Array[]) => { let i = 0; return new ReadableStream<Uint8Array>({ pull(k) { if (i < list.length) k.enqueue(list[i++]!); else k.close(); } }); };
const latin = (s: string) => headerSafe(s).replace(/[^\x20-\x7e]/g, '?') || 'x';
const jsonOr = (s: string): any => { try { return JSON.parse(s); } catch { return undefined; } };
const appOf = async (c: Case, t: Target): Promise<any> => {
  const main = await t.lib();
  const M = c.edge ? await t.lib('edge') : main;
  return { M, main, app: new (c.edge ? M.BareEdge : M.BareJS)() };
};
/** Sends one request in memory and reads the answer. The status does not matter here. */
const call = (app: any, url: string, init?: any): Job => async () => {
  let req: Request;
  try { req = new Request(url.startsWith('/') ? `http://localhost${url}` : url, init); } catch { return; }
  try { await (await app.fetch(req)).arrayBuffer(); } catch {}
};
const post = (body: any, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) });

let dir = '';
const files = (): string => {
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'fuzz-slow-'));
    writeFileSync(join(dir, 'a.txt'), 'abc '.repeat(20_000));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
};

/** One small app per header, so that a finding names the parser. */
const HEADERS: Record<string, { header: string; dict: string[]; app: (x: { M: any; main: any; app: any }, t: Target) => unknown; url?: string; init?: any }> = {
  cookies: { header: 'cookie', dict: ['a', '=', ';', '; ', 'a=1;', '"', '%20', 'k«i»=1; '], app: ({ app }) => app.get('/', (ctx: any) => `${Object.keys(ctx.cookies).length}${ctx.cookies.z}`) },
  signedCookie: { header: 'cookie', dict: ['a=', '.', 'x', '%2e', ';', '; a=1.', '%', '='], app: ({ app }) => app.get('/', async (ctx: any) => String(await ctx.getSignedCookie('a', 'k'))) },
  csrf: { header: 'cookie', dict: ['csrf_token=', ';', '=', ' ', 'csrf_token', 'a;'], app: ({ app, M }) => { app.use(M.csrf({ requireToken: true, allowMissingOrigin: true })); app.post('/', () => 'x'); }, init: { method: 'POST', body: 'x' } },
  acceptEncoding: { header: 'accept-encoding', dict: ['gzip', ',', ';', 'q=', '0', '.', ' ', 'q', '=', 'br;q=0.1,', '*'], app: ({ app, main }) => { app.use(main.compress()); app.get('/', () => 'text '.repeat(400)); } },
  ifNoneMatch: { header: 'if-none-match', dict: ['"', 'W/', ',', '*', ' ', '"a",', '\\', 'W/"'], app: ({ app, M }) => { app.use(M.etag()); app.get('/', () => 'x'); } },
  range: { header: 'range', url: '/a.txt', dict: ['bytes=', '0-', '-', ',', '1', ' ', '0-1,', '9'], app: ({ app, main }) => app.use(main.staticFile(files())) },
  rangeFile: { header: 'range', dict: ['bytes=', '0-', '-', ',', '1', ' ', '0-1,', '9'], app: ({ app, main }) => app.get('/', (ctx: any) => main.file('a.txt', { root: files(), req: ctx.req, ctx })) },
  staticNoneMatch: { header: 'if-none-match', url: '/a.txt', dict: ['"', 'W/', ',', '*', ' ', '"a",'], app: ({ app, main }) => app.use(main.staticFile(files())) },
  modifiedSince: { header: 'if-modified-since', url: '/a.txt', dict: ['Mon, ', '01 ', 'Jan ', '2020 ', '(', ')', '0', ' GMT', ':'], app: ({ app, main }) => app.use(main.staticFile(files())) },
  origin: { header: 'origin', dict: ['https://', 'a.', '.com', ':', '/', 'null', 'x'], app: ({ app, M }) => { app.use(M.cors({ origin: ['https://a.com', 'https://b.com'], credentials: true })); app.use(M.csrf({ allowedOrigins: ['https://a.com'] })); app.post('/', () => 'x'); }, init: { method: 'POST', body: 'x' } },
  host: { header: 'host', dict: ['a.', ':', '80', ',', '[', ']', '@', 'x', ' '], app: ({ app, M }) => { app.use(M.csrf()); app.post('/', () => 'x'); }, init: { method: 'POST', body: 'x', headers: { origin: 'http://localhost' } } },
  forwardedFor: { header: 'x-forwarded-for', dict: ['10.0.0.1', ',', ', ', ':', '1.', '[', ']', '::', '10.0.0.1,', ' ', 'f', '10.0.0.1:1,', '"'], app: ({ app }) => { app.trustProxy(['10.0.0.0/8', '127.0.0.1', '::1', 'fd00::/8']); app.get('/', (ctx: any) => ctx.ip); } },
  bearer: { header: 'authorization', dict: ['Bearer ', '.', 'eyJhbGciOiJIUzI1NiJ9', 'e30', ' ', '=', '-', '_', 'A'], app: ({ app, M }) => { app.use(M.bareAuth('sekret-sekret-sekret-sekret-1234')); app.get('/', () => 'x'); } },
  basic: { header: 'authorization', dict: ['Basic ', 'Og==', ':', '=', 'A', 'Ojo6', ' '], app: ({ app, M }) => { app.use(M.basicAuth({ user: 'u', pass: 'p' })); app.get('/', () => 'x'); } },
  idempotencyKey: { header: 'idempotency-key', dict: ['a', ':', ' ', '"', ','], app: ({ app, M }) => { app.use(M.idempotency()); app.post('/', () => 'x'); }, init: { method: 'POST', body: 'x' } },
  webhookSignature: { header: 'x-bare-signature', dict: ['t=', '1', ',', 'v1=', 'a', '=', ' ', 'v1=aa,', 't=1,'], app: async ({ app }, t) => app.post('/', (await t.lib('webhooks')).verifyWebhook({ secret: ['s', 'k'], toleranceSec: 0 }), () => 'x'), init: { method: 'POST', body: '{}' } },
  contentType: { header: 'content-type', dict: ['multipart/form-data', ';', ' ', 'boundary=', '"', '\\', '=', 'a', 'application/json', 'charset='], app: ({ app }) => app.post('/', async (ctx: any) => { try { await ctx.jsonBody(); } catch {} for await (const p of ctx.uploadStream?.() ?? []) void p; return 'x'; }), init: { method: 'POST', body: '--a--' } },
  acceptLanguage: { header: 'accept-language', dict: ['en', ',', ';q=0.1', ' ', '*'], app: async ({ app }, t) => app.get('/', (await t.lib('cache')).cache({ cache: (await t.lib('store')).toCacheStore((await t.lib('store')).memoryStore()), vary: ['accept-language'] }), () => 'x') },
  requestId: { header: 'x-request-id', dict: ['a', ' ', '-', ',', '"'], app: ({ app, M }) => { app.use(M.tracing()); app.get('/', (ctx: any) => ctx.requestId); } },
  traceparent: { header: 'traceparent', dict: ['00-', '0af7651916cd43dd8448eb211c80319c', '-', '01', 'a', ' '], app: ({ app, M }) => { app.use(M.tracing()); app.get('/', () => 'x'); } },
  accept: { header: 'accept', dict: ['text/event-stream', 'application/json', ',', ';', '*/*', 'q=', ' '], app: async ({ app }, t) => { app.get('/x', () => 'x'); app.use((await t.lib('mcp')).mcp()); }, url: '/mcp', init: { method: 'POST', body: '{"jsonrpc":"2.0","id":1,"method":"ping"}', headers: { 'content-type': 'application/json' } } }
};

const Union = { $id: 'T', anyOf: [{ type: 'object', properties: { k: { const: 't' } }, required: ['k'], additionalProperties: false }, { type: 'object', properties: { k: { const: 'g' }, kids: { type: 'array', items: { $ref: '#' } } }, required: ['k', 'kids'], additionalProperties: false }] };
const SCHEMAS: Record<string, any> = {
  unique: { type: 'object', properties: { l: { type: 'array', uniqueItems: true } }, required: ['l'] },
  tree: { type: 'object', properties: { l: { $ref: '#/$defs/N' } }, required: ['l'], $defs: { N: { anyOf: [{ type: 'object', properties: { v: { type: 'number' } }, required: ['v'] }, { type: 'object', properties: { kids: { type: 'array', items: { $ref: '#/$defs/N' } }, a: { type: 'string' } }, required: ['kids'] }, { type: 'object', properties: { kids: { type: 'array', items: { $ref: '#/$defs/N' } }, b: { type: 'string' } }, required: ['kids'] }] } } },
  names: { type: 'object', properties: { l: { type: 'object', propertyNames: { pattern: '^[a-z0-9]+$' }, patternProperties: { '^a': { type: 'number' } }, additionalProperties: false } }, required: ['l'] },
  list: { type: 'object', properties: { l: { type: 'array', items: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'], additionalProperties: false }, contains: { type: 'object' } } }, required: ['l'] }
};
const JSON_DICT = ['{"l":[', ']}', '{"l":{', '}}', '1,', '1', '"a",', '{}', '{"id":1},', '{"a":«i»},', '"«i»",', '"a«i»":1,', '"a":1', '[', ']', '{"kids":[', '{"v":1}', '{"l":', '}', '"constructor",', '"__proto__":1,', '"\\u005f",', '["constructor",', '{"$bare":"set","v":[', '{"$bare":"escaped","v":', ' ', 'null'];
const JSON_WRAP: Kind['wrap'] = [['{"l":[', 'null]}'], ['{"l":{', '"z":1}}'], ['{"l":', '}', ']}'], ['{"l":', '}', '}'], ['[', '1]'], ['[', ']', ']'], ['["constructor",', '1]'], ['{"__proto__":1,', '"z":1}'], ['{"l":["', '"]}']];
const JSON_UNITS = ['1,', '«i»,', '"a",', '{"a":«i»},', '{"id":«i»},', '{"a":[«i»,{}],"b":"x"},', '[«i»],', '"a«i»":1,', '"a«i»":{"b":[]},', '{"kids":[', '{"a":', '{"v":«i»},', 'null,'];
const FORMATS = ['email', 'uuid', 'uri', 'url', 'date-time', 'date', 'time', 'ipv4', 'ipv6', 'hostname'];

const KINDS: Record<string, Kind> = {
  query: {
    max: 256_000, dict: ['a', '=', '&', '%20', '%', '+', 'a&', 'a«i»&', 'a[«i»]=1&', '&&', '==', ';', '%zz'],
    async prepare(input, c, t) {
      const { app } = await appOf(c, t);
      app.get('/', (ctx: any) => `${Object.keys(ctx.query).length}${ctx.getQuery?.('zz')}${ctx.queryAll?.('zz')?.length}`);
      return call(app, `/?${input}`);
    }
  },
  path: {
    max: 64_000, dict: ['a', '/', '/a', '%2f', '%', '.', '..', '%2e', '1', '-', '/a/b', '//', 'x/1'],
    async prepare(input, c, t) {
      const { app } = await appOf(c, t);
      app.get('/a/:x{[a-z]+}/b/:y{[0-9]+}', () => 'x');
      app.get('/a/:x/b/:y?', () => 'x');
      app.get('/:n{[^.]+}', () => 'x');
      app.get('/:n{[a-z0-9]+(?:-[a-z0-9]+)*}/z', () => 'x');
      app.get('/a/*', (ctx: any) => ctx.params['*']);
      return call(app, `/${input}`);
    }
  },
  staticPath: {
    max: 64_000, dict: ['a', '/', '.', '..', '%2e', '%2f', '%', '\\', '%5c', '%00', 'a.txt', '//', './'],
    async prepare(input, c, t) {
      const { app, main } = await appOf(c, t);
      app.use(main.staticFile(files()));
      return call(app, `/${input}`);
    }
  },
  json: {
    max: 1_000_000, rate: 90, dict: JSON_DICT, wrap: JSON_WRAP, units: JSON_UNITS,
    base: (input) => { try { JSON.parse(input); } catch {} },
    async prepare(input, c, t) {
      const { app } = await appOf(c, t);
      app.post('/', async (ctx: any) => { try { await ctx.jsonBody(); } catch {} return 'x'; });
      return call(app, '/', post(input));
    }
  },
  rpc: {
    max: 64_000, rate: 8000, dict: ['[', ']', '{"jsonrpc":"2.0","id":«i»,"method":"f"},', '{"jsonrpc":"2.0","id":1,"method":"f"}', '1,', '{},', '{"method":"', '"}', 'a'],
    async prepare(input, c, t) {
      const { main } = await appOf(c, t);
      const app = new main.BareJS();
      app.rpc('/', { f: () => 1 });
      return call(app, '/', post(input));
    }
  },
  mcp: {
    max: 64_000, rate: 8000, dict: ['[', ']', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"', '","arguments":{}}}', '{"jsonrpc":"2.0","id":1,"method":"resources/read","params":{"uri":"', '"}}', 'get_', '_', 'by_', '{"jsonrpc":"2.0","id":«i»,"method":"ping"},', '{"jsonrpc":"2.0","id":1,"method":"ping"}', '/', 'a', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_u_by_id","arguments":{"id":"'],
    async prepare(input, c, t) {
      const { app } = await appOf(c, t);
      app.get('/u/:id', (ctx: any) => ctx.params.id);
      app.get('/w/*', (ctx: any) => ctx.params['*']);
      app.use((await t.lib('mcp')).mcp());
      return call(app, '/mcp', post(input, { accept: 'application/json, text/event-stream' }));
    }
  },
  partHeader: {
    max: 32_000, rate: 8000, chunks: true, dict: ['X: ', '\r', '\n', '\r\n', 'a', ' ', 'Content-Disposition: form-data; name="', '"', ';', '\\', 'filename*=', ':', '\r\n\r', "filename=\"", '%22'],
    async prepare(input, _, t) { return upload(t, _, `--b\r\n${input}`, 'b'); }
  },
  partBody: {
    max: 512_000, rate: 1200, chunks: true, dict: ['\r', '\n', '\r\n', '-', '--', '\r\n--', '\r\n-', 'a', '\r\n--c', 'b', '\r\n--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n'],
    async prepare(input, c, t) { return upload(t, c, `--b\r\nContent-Disposition: form-data; name="a"\r\n\r\n${input}\r\n--b--`, 'b'); }
  },
  boundary: {
    max: 1_000_000, rate: 1200, chunks: true, dict: ['-', '--', 'x', 'a', '\r\n', '\r\n--', 'ab', '='],
    async prepare(input, c, t) {
      // The boundary is made of the same text as the body, so it almost matches everywhere
      const b = (input.replace(/[^!#-:<-~]/g, '') || 'b').slice(0, Math.min(7000, Math.ceil(input.length / 64)));
      return upload(t, c, input, `${b}x`);
    }
  },
  schemaBody: {
    max: 256_000, rate: 2500, dict: JSON_DICT, wrap: JSON_WRAP, units: JSON_UNITS,
    async prepare(input, c, t) {
      const { M, main, app } = await appOf(c, t);
      Object.keys(SCHEMAS).forEach((k) => { try { app.post(`/${k}`, c.edge ? { body: SCHEMAS[k] } : { body: SCHEMAS[k], stripUnknown: true }, () => 'x'); } catch { app.post(`/${k}`, (M.native ?? main.native)(SCHEMAS[k]), () => 'x'); } });
      const jobs = Object.keys(SCHEMAS).map((k) => call(app, `/${k}`, post(input)));
      return async () => { for (const j of jobs) await j(); };
    }
  },
  format: {
    max: 256_000, rate: 1200, dict: ['a', '@', '.', '-', ':', '1', '//', 'http://', '2020-01-01', 'T', '00:00:00', '.0', 'Z', '::', 'a.', 'a-', ' ', '%', '['],
    async prepare(input, c, t) {
      const { app } = await appOf(c, t);
      const v = input.toWellFormed();
      for (const f of FORMATS) app.post(`/${f}`, { body: { type: 'object', properties: { v: { type: 'string', format: f } }, required: ['v'] } }, () => 'x');
      const jobs = FORMATS.map((f) => call(app, `/${f}`, post(JSON.stringify({ v }))));
      return async () => { for (const j of jobs) await j(); };
    }
  },
  responseSchema: {
    max: 128_000, rate: 5000, units: ['{"k":"g","_id":1,"kids":[', '{"k":"g","kids":[', '{"k":"t","_id":1},', '{"k":"g","kids":[{"k":"t","x":1}]},'], wrap: [['', '{"k":"t"}', ']}'], ['', ''], ['{"k":"g","kids":[', '{"k":"t"}]}']], dict: ['{"k":"g","_id":1,"kids":[', '{"k":"t","_id":1}', ']}', '{"k":"t"},', '{"k":"g","kids":[]},', '1,', '{"k":"g","kids":[', '{"a":1},', ',{"k":"t"}]}', '{"k":"t","_id":1},'],
    async prepare(input, c, t) {
      const { main } = await appOf(c, t);
      // A user can store such a value, and the answer has to strip it. Very deep values may be refused.
      const v = jsonOr(input);
      if (v === undefined) return () => {};
      const T = main.Type;
      const Tree = T.Recursive((This: any) => T.Union([T.Object({ k: T.Literal('t') }, { additionalProperties: false }), T.Object({ k: T.Literal('g'), kids: T.Array(This) }, { additionalProperties: false })]));
      const app = new main.BareJS();
      app.get('/t', { response: Tree }, () => v);
      app.get('/n', { response: Union }, () => v);
      const jobs = [call(app, '/t'), call(app, '/n')];
      return async () => { for (const j of jobs) await j(); };
    }
  },
  sseClient: {
    max: 768_000, rate: 1200, chunks: true, wrap: [['data: ', '\n\n'], ['data: "', '"\n\n']], dict: ['data: ', '\n', '\n\n', '\r\n', '\r', 'x', '"', 'data: 1\n\n', ':', 'event: a\n', 'id: 1\n', 'data: a\n', ' '],
    async prepare(input, c, t) {
      const { bareClient } = await t.lib('client');
      const list = pieces(input, c.chunk);
      const client = bareClient('http://x', { fetch: async () => new Response(streamOf(list), { headers: { 'content-type': 'text/event-stream' } }) });
      return async () => { try { const r = await client.get('/s'); for await (const x of r?.data?.[Symbol.asyncIterator] ? r.data : r) void x; } catch {} };
    }
  },
  sseOpenAI: {
    max: 768_000, rate: 1200, chunks: true, wrap: [['data: {"choices":[{"delta":{"content":"', '"}}]}\n\n'], ['data: ', '\n\n']], dict: ['data: ', '\n', '\n\n', '\r\n', 'x', '{"choices":[{"delta":{"content":"', '"}}]}', 'data: {"choices":[{"delta":{"content":"a"}}]}\n\n', ':', ' ', '\r', 'data: [DONE]'],
    async prepare(input, c, t) {
      const { parseOpenAISSE } = await t.lib('ai');
      const list = pieces(input, c.chunk);
      return async () => { try { for await (const x of parseOpenAISSE(streamOf(list))) void x; } catch {} };
    }
  },
  sseMcp: {
    max: 768_000, rate: 1200, chunks: true, wrap: [['data: {"jsonrpc":"2.0","id":2,"result":{"tools":[],"x":"', '"}}\n\n'], ['data: ', '\n\n']], dict: ['data: ', '\n', '\n\n', '\r\n', 'x', '{"jsonrpc":"2.0","id":2,"result":{"tools":[],"x":"', '"}}', ':', ' ', 'data: {}\n\n', '\r', 'data: a\n'],
    async prepare(input, c, t) {
      const { toolsFromMcp } = await t.lib('agent');
      const list = pieces(input, c.chunk);
      const fetchImpl = async (_u: any, init: any) => {
        const m = jsonOr(String(init?.body ?? '')) ?? {};
        return m.method === 'tools/list' ? new Response(streamOf(list), { headers: { 'content-type': 'text/event-stream' } }) : Response.json({ jsonrpc: '2.0', id: m.id ?? 1, result: {} });
      };
      return async () => { try { await toolsFromMcp('http://x/', { fetchImpl }); } catch {} };
    }
  },
  transformer: {
    max: 256_000, rate: 2500, units: JSON_UNITS, wrap: [...JSON_WRAP!, ['{"$bare":"map","v":[', '[1,2]]}'], ['{"$bare":"bigint","v":"', '"}'], ['{"$bare":"set","v":[', '1]}'], ['{"$bare":"regexp","v":["', '",""]}'], ['{"$bare":"url","v":"http://a/', '"}']], dict: [...JSON_DICT, '{"$bare":"map","v":[', '[1,2],', '{"$bare":"bigint","v":"', '9', '"}', '{"$bare":"date","v":"', '{"$bare":"url","v":"http://a/', '{"$bare":"regexp","v":["'],
    async prepare(input, _, t) {
      const { bareTransformer: T } = await t.lib('client');
      const v = jsonOr(input);
      return () => { try { T.serialize(T.deserialize(v)); } catch {} };
    }
  },
  escape: {
    max: 512_000, rate: 1200, dict: ['<', '&', '"', "'", 'a', '&lt;', 'javascript:', ' ', '\t', '\0', '>', '/'],
    async prepare(input, _, t) {
      const { html, escapeHtml } = await t.lib('html');
      const J = await t.lib('jsx');
      return async () => { escapeHtml(input); String(html`<a title="${input}">${input}</a>`); await J.renderToString(J.jsx('a', { href: input, class: input, style: { color: input }, children: input })); };
    }
  },
  wsBytes: {
    max: 4_000_000, rate: 60, chunks: true, engines: ['http', 'uws'], dict: ['a', 'x'],
    prepare: (input, c, t) => socket(t, [wsFrame(2, Buffer.from(input))], Math.max(4096, c.chunk))
  },
  wsFragments: {
    max: 64_000, rate: 12_000, engines: ['http', 'uws'], dict: ['a', '', 'x', 'aaaaaaaa'],
    prepare(input, c, t) {
      const size = Math.max(1, c.unit.length);
      const frames: Buffer[] = [];
      for (let i = 0; i < input.length; i += size) frames.push(wsFrame(i === 0 ? 1 : 0, input.slice(i, i + size).replace(/[^\x20-\x7e]/g, '?'), { fin: false }));
      frames.push(wsFrame(frames.length ? 0 : 1, ''));
      return socket(t, frames, 65_536);
    }
  },
  // Not on Deno or Bun: their asynchronous zlib functions can block the event loop past 50 ms on large inputs without BareJS
  compress: {
    max: 4_000_000, block: 50, engines: ['http', 'uws'], dict: ['{"i":«i»,"n":"name«i»"},', 'a', '«i» ', '\n'],
    async prepare(input, c, t) {
      const { app, main } = await appOf({ ...c, edge: false }, t);
      app.get('/', main.compress(), () => new Response(input, { headers: { 'content-type': 'application/json' } }));
      const jobs = ['br', 'gzip', 'zstd'].map((e) => call(app, '/', { headers: { 'accept-encoding': e } }));
      return async () => { for (const j of jobs) await j(); };
    }
  },
  queue: {
    max: 200_000, block: 120, rate: 4000, dict: ['a', 'job'],
    async prepare(input, _, t) {
      const store = (await t.lib('store')).memoryStore();
      const { createQueue } = await t.lib('queue');
      const q = createQueue({ store: { ...store, set: async (k: string, v: any) => store.set(k, JSON.parse(JSON.stringify(v))) } });
      t.cleanup(() => q.stop());
      return async () => { for (let i = 0; i < input.length / 80; i++) q.enqueue('j', { i }); await sleep(20); await q.stop(); };
    }
  },
  memoryStore: {
    max: 320_000, rate: 600, dict: ['a', 'key'],
    async prepare(input, _, t) {
      const n = Math.max(8, Math.floor(input.length / 32));
      const s = (await t.lib('store')).memoryStore({ maxEntries: n });
      for (let i = 0; i < n; i++) await s.set(`k${i}`, 1, 1e6);
      return async () => { for (let i = 0; i < n / 3; i++) await s.set(`n${i}`, 1, 1e6); };
    }
  },
  clientFlood: {
    max: 64_000, rate: 20_000, dict: ['10.0.', '1', '.'],
    async prepare(input, c, t) {
      const { app, M } = await appOf(c, t);
      const n = Math.max(8, Math.floor(input.length / 32));
      app.use(M.rateLimit({ max: 1, windowMs: 60_000, maxEntries: Math.ceil(n / 2), keyGenerator: (ctx: any) => ctx.req.headers.get('x-id') }));
      app.use(M.idempotency({ maxKeys: Math.ceil(n / 2) }));
      app.post('/', () => 'x');
      return async () => { for (let i = 0; i < n; i++) await call(app, '/', { method: 'POST', body: 'x', headers: { 'x-id': `c${i >> 1}`, 'idempotency-key': `k${i}` } })(); };
    }
  },
  memorySearch: {
    max: 2_400_000, block: 60, dict: ['word«i» ', 'a', 'lorem ', '«i» ', '.'],
    async prepare(input, _, t) {
      const m = (await t.lib('memory')).createMemory();
      const scope = { tenantId: 't', userId: 'u', namespace: 'n' };
      for (let i = 0; i * 16_000 < input.length; i++) await m.save(scope, { id: `r${i}`, title: `t${i}`, type: 'note', content: input.slice(i * 16_000, (i + 1) * 16_000).toWellFormed().trim() || 'x' });
      return () => m.search(scope, 'word7 word70 lorem');
    }
  }
};
for (const [name, h] of Object.entries(HEADERS)) {
  KINDS[name] = {
    max: 64_000, dict: h.dict,
    async prepare(input, c, t) {
      const x = await appOf(c, t);
      await h.app(x, t);
      return call(x.app, h.url ?? '/', { ...h.init, headers: { ...h.init?.headers, [h.header]: latin(input) } });
    }
  };
}

const upload = async (t: Target, c: Case, body: string, boundary: string): Promise<Job> => {
  const { app } = await appOf({ ...c, edge: false }, t);
  app.post('/', async (ctx: any) => { try { for await (const p of ctx.uploadStream()) if (p.stream) await new Response(p.stream).arrayBuffer(); } catch {} return 'x'; });
  const list = pieces(body, c.chunk);
  return () => call(app, '/', post(streamOf(list), { 'content-type': `multipart/form-data; boundary="${boundary}"` }))();
};

const servers = new WeakMap<object, Promise<number>>();
/** Writes frames in small pieces and waits until the whole message arrived. */
const socket = async (t: Target, frames: Buffer[], chunk: number): Promise<Job> => {
  const port = await (servers.get(t) ?? servers.set(t, (async () => {
    const app = new (await libWithoutWs(t)).BareJS();
    app.ws('/ws', { message(ws: any, m: any) { ws.send(`got${m.length}`); } });
    return t.serve(app);
  })()).get(t)!);
  const s = net.connect(port, '127.0.0.1');
  s.setNoDelay(true);
  s.on('error', () => {});
  t.cleanup(() => s.destroy());
  await new Promise<void>((r) => { s.once('data', () => r()); s.once('close', () => r()); s.write(wsHandshake('/ws')); });
  const bytes = Buffer.concat(frames);
  return async () => {
    let done = false;
    const end = new Promise<void>((r) => { const f = () => { done = true; r(); }; s.once('data', f); s.once('close', f); });
    for (let i = 0; i < bytes.length && !done; i += chunk) {
      s.write(bytes.subarray(i, i + chunk));
      await new Promise((r) => setImmediate(r));
    }
    await Promise.race([end, sleep(3000)]);
    s.destroy();
  };
};

/** Runs one job and returns its CPU time and the longest stretch in which no timer could run. */
const measure = async (k: Kind, c: Case, size: number, t: Target): Promise<{ ms: number; block: number }> => {
  const job = await k.prepare(build(c, size), c, t);
  let block = 0;
  let last = cpu();
  const tick = () => { const n = cpu(); block = Math.max(block, n - last); last = n; };
  const timer = k.block ? setInterval(tick, 1) : undefined;
  if (timer) { await sleep(3); block = 0; last = cpu(); }
  const from = cpu();
  await job();
  const ms = cpu() - from;
  if (timer) { await sleep(3); clearInterval(timer); }
  return { ms, block };
};

/** A regular expression that a client sends as a value. The text is short, so any long match is backtracking. */
const regexp = async (c: Case, t: Target): Promise<string[]> => {
  const { bareTransformer } = await t.lib('client');
  const source = build(c, Math.min(240, Math.max(1, c.size)));
  const re = bareTransformer.deserialize({ $bare: 'regexp', v: [source, ''] });
  if (!(re instanceof RegExp)) return ['regexp:refused'];
  const letters = [...new Set(source.replace(/\\[a-zA-Z]|\{[^}]*\}/g, '').match(/[a-z0-9 ]/g) ?? [])].slice(0, 2);
  for (const ch of new Set([...letters, 'a'])) {
    for (const end of ['', '!']) {
      // Longer step by step, so that an exponential one is seen before it blocks the process
      for (const n of [10, 16, 20, 24, 28, 34, 40, 50, 60, 75, 90, 120]) {
        const s = ch.repeat(n) + end;
        const once = () => { const a = cpu(); re.test(s); return cpu() - a; };
        if (once() > 60 && Math.min(once(), once()) > 60) fail('slow-input: regexp value of bareTransformer backtracks', { source, text: `${ch} x ${n} + "${end}"`, ms: Math.round(once()) });
      }
    }
  }
  return ['regexp:accepted'];
};

const names = [...Object.keys(KINDS), 'regexp'];
const REGEXP_DICT = ['a', '\\w', '.', '[a-z]', '(?:a|b)', '(a)', '*', '+', '?', '{0,99}', '{1,3}', '{2,}', '*?', 'b', '^', '$', '|', '(?=a)', '(?:a', ')', '\\d', 'a{0,9}', '\\b'];
const seed = (target: string, unit: string, size: number, more: Partial<Case> = {}): Case => ({ target, edge: false, prefix: '', unit, tail: '', suffix: '', size, chunk: 1_000_000, ...more });

const area: Area<Case> = {
  id: 13, name: 'slow-input', title: 'Small input that costs much CPU', engines: ['bun', 'http', 'uws'], noisy: true, timeoutMs: 30_000,
  free: ['prefix', 'unit', 'tail', 'suffix', 'size', 'chunk'],
  seeds: [
    seed('json', '1,', 1_000_000, { prefix: '["constructor",', suffix: '1]' }),
    seed('boundary', '-', 1_000_000),
    seed('partHeader', '\r', 16_000, { prefix: 'X: ', chunk: 1 }),
    seed('query', 'a«i»&', 256_000),
    seed('cookies', 'a;', 64_000),
    seed('schemaBody', '{"a":«i»},', 200_000, { prefix: '{"l":[', suffix: '1]}' }),
    seed('schemaBody', '{"kids":[', 4000, { prefix: '{"l":', suffix: '}', tail: ']}' }),
    seed('responseSchema', '{"k":"g","_id":1,"kids":[', 480, { prefix: '', tail: ']}', suffix: '' }),
    seed('regexp', 'a{0,99}a', 47, { prefix: '^', suffix: 'b$' }),
    seed('sseOpenAI', 'x', 512_000, { prefix: 'data: {"choices":[{"delta":{"content":"', suffix: '"}}]}\n\n', chunk: 64 }),
    seed('sseClient', 'x', 512_000, { prefix: 'data: "', suffix: '"\n\n', chunk: 64 }),
    seed('sseMcp', 'x', 512_000, { prefix: 'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[],"x":"', suffix: '"}}\n\n', chunk: 64 }),
    seed('wsBytes', 'a', 4_000_000, { chunk: 4096 }),
    seed('wsFragments', 'a', 32_000),
    seed('compress', '{"i":«i»,"n":"name«i»"},', 3_400_000, { prefix: '[', suffix: '1]' }),
    seed('queue', 'a', 200_000),
    seed('memoryStore', 'a', 320_000),
    seed('memorySearch', 'word«i» ', 2_400_000),
    ...names.map((n) => seed(n, (KINDS[n]?.dict ?? REGEXP_DICT)[0]!, 16_000, { edge: true, chunk: 1000 }))
  ],
  gen(r: Rng) {
    if (r.bool(0.12)) {
      const atom = () => r.pick(['a', 'a', '\\w', '.', '[a-z]', '(?:a|b)', '(a)', '\\d', '[^b]', 'b', '(?=a)', ' ']);
      const quant = () => r.pick(['*', '+', '?', '*?', '+?', `{0,${r.pick([1, 3, 9, 99])}}`, '{1,3}', '{2,}', `{${r.int(1, 9)}}`]);
      const unit = Array.from({ length: r.int(1, 3) }, () => atom() + (r.bool(0.7) ? quant() : '')).join('');
      return { target: 'regexp', edge: false, prefix: r.pick(['', '^', atom(), atom() + quant()]), unit: r.bool(0.2) ? `(${unit})${quant()}` : unit, tail: '', suffix: r.pick(['', '$', 'b$', atom()]), size: r.pick([5, 15, 30, 60, 120, 240]), chunk: 1 };
    }
    const target = r.pick(names);
    const k = KINDS[target];
    const dict = k?.dict ?? REGEXP_DICT;
    const wrap = k?.wrap && r.bool(0.7) ? r.pick(k.wrap) : undefined;
    const part = (max: number) => Array.from({ length: r.int(0, max) }, () => (r.bool(0.85) ? r.pick(dict) : r.string(1))).join('');
    return {
      target, edge: r.bool(0.25), prefix: wrap?.[0] ?? part(2), unit: k?.units && r.bool() ? r.pick(k.units) : part(2) || r.pick(dict), tail: wrap?.[2] ?? (r.bool(0.2) ? part(1) : ''), suffix: wrap?.[1] ?? part(2),
      size: r.bool(0.3) ? k?.max ?? 60 : Math.min(k?.max ?? 60, r.pick([30, 60, 500, 4000, 16_000, 64_000, 256_000, 1_000_000])),
      chunk: k?.chunks ? r.pick([1, 1, 7, 64, 256, 4096, 1_000_000]) : 1_000_000
    };
  },
  async run(c, t) {
    if (c.target === 'regexp') return regexp(c, t);
    const k = KINDS[c.target]!;
    if (k.engines ? !k.engines.includes(t.engine) : t.engine === 'uws') return [`skip:${c.target}`];
    const size = Math.max(32, Math.min(k.max, Math.floor(c.size) || 0));
    const seen = [`${c.target}:${c.edge}`];
    // Deno needs up to twice the time of Node.js for the same work
    const allowed = (n: number) => (60 + (n * (k.rate ?? 1500)) / 1e6) * (t.engine === 'deno' ? 2 : 1);
    let small = { ms: 0, block: 0 };
    // Starts small, so that a very bad input is seen before it takes minutes
    for (const n of [size >> 4, size >> 2, size]) {
      let now = await measure(k, c, n, t);
      const best = async (at: number, first: { ms: number; block: number }, times: number) => {
        let b = first;
        for (let i = 0; i < times; i++) { const x = await measure(k, c, at, t); b = { ms: Math.min(b.ms, x.ms), block: Math.min(b.block, x.block) }; }
        return b;
      };
      const suspicious = () => now.ms > allowed(n) || (!k.block && now.ms > 40 && now.ms > 7 * small.ms) || (k.block !== undefined && now.block > k.block);
      if (suspicious()) {
        now = await best(n, now, now.ms > 1000 ? 1 : 3);
        if (k.block !== undefined && now.block > k.block) fail(`slow-input: ${c.target} blocks the event loop`, { bytes: n, block: Math.round(now.block), allowed: k.block });
        const input = k.base ? build(c, n) : '';
        const runtime = k.base ? Math.min(...[0, 0, 0].map(() => { const from = cpu(); k.base!(input); return cpu() - from; })) : 0;
        if (now.ms <= 40 + 4 * runtime) { small = now; continue; }
        const slow = now.ms > allowed(n);
        let growth = 0;
        if (now.ms > 40 && !k.block) { const quarter = await best(n >> 2, await measure(k, c, n >> 2, t), 2); growth = now.ms / Math.max(0.5, quarter.ms); }
        // Compiling an expression can make one step look steep, so a steep one must go on at the next size
        if (!slow && growth > 7 && (await measure(k, c, n * 2, t)).ms / now.ms < 3) growth = 0;
        if (slow || growth > 7) fail(`slow-input: ${c.target} costs too much CPU`, { bytes: n, ms: Math.round(now.ms), allowed: Math.round(allowed(n)), 'growth for 4x the size': Number(growth.toFixed(1)) });
      }
      small = now;
    }
    if (small.ms > 15) seen.push(`${c.target}:warm`);
    return seen;
  }
};
export default area;
