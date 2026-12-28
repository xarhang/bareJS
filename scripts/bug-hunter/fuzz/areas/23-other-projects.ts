/**
 * Kinds of bugs that people reported to other frameworks and servers, in any language, and that no other area looks for.
 * KNOWN-BUGS.md lists all kinds, where they come from, and the area that covers each. A rule here follows the standard
 * (RFC 9110 for ranges and `Accept-Encoding`, the HTML standard for events, the Prometheus text format), or compares two
 * ways to do the same thing, so it also finds the forms that nobody has reported. What a standard leaves open is no problem.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import type { Rng } from '../../prng.ts';
import { fail, text, type Area, type Target } from '../core.ts';
import { exchange, header, headerSafe, rawRequest } from '../net.ts';

interface RangeCase { kind: 'range'; by: 'file' | 'root' | 'static'; small: boolean; asks: Array<{ method: string; status: number; tag: string; range: string; ifRange: string }> }
interface AcceptCase { kind: 'accept'; by: 'compress' | 'static'; offers: string[]; codings: Array<{ name: string; q: string; space: string; upper: boolean }> }
interface Reply { path: string; how: string; status: number; vary: string }
interface StateCase { kind: 'state'; mws: string[]; replies: Reply[]; calls: Array<{ at: number; method: string; origin: string; inm: boolean }> }
interface Ev { data: string; json: boolean; event?: string; id?: string; retry?: number }
interface SseCase { kind: 'sse'; via: 'send' | 'iterator'; events: Ev[] }
interface ReadCase { kind: 'sseclient'; events: Ev[]; ends: string[]; extra: string[]; bom: boolean; cuts: number[] }
interface RpcCase { kind: 'rpc'; paths: Array<{ words: string[]; verb: string }> }
interface MetricsCase { kind: 'metrics'; prefix: string; items: Array<{ gauge: boolean; name: string; help: string; labels: Array<{ k: string; v: string }>; n: number }> }
interface BodyCase { kind: 'body'; type: string; body: string; ops: string[]; late: boolean }
interface McpCase { kind: 'mcp'; uris: string[]; reads: string[] }
type Shape = { k: string; of: Shape[] };
interface SpecCase { kind: 'openapi'; lib: 'zod' | 'typebox'; at: 'body' | 'query'; schemas: Shape[] }
interface TypeCase { kind: 'type'; names: string[] }
type Case = RangeCase | AcceptCase | StateCase | SseCase | ReadCase | RpcCase | MetricsCase | BodyCase | McpCase | SpecCase | TypeCase;

const req = (path: string, init?: RequestInit): Request => new Request(`http://localhost${path}`, init);
const folder = (t: Target): string => {
  const dir = mkdtempSync(join(tmpdir(), 'fuzz-others-'));
  t.cleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ── Range and If-Range (RFC 9110, 13.1.5 and 14.2) ───────────────────────────────────────────────────────────────────
const TEXT = 'The quick brown fox jumps over the lazy dog';
const rangeRun = async (c: RangeCase, t: Target): Promise<string[]> => {
  const { BareJS, compress, file, staticFile } = await t.lib();
  const root = folder(t);
  writeFileSync(join(root, 'a.txt'), TEXT);
  const seen: string[] = [];
  for (const q of c.asks) {
    const tag = headerSafe(q.tag).replace(/[^\x20-\x7e]/g, '');
    const status = q.status >= 200 && q.status <= 599 && ![204, 205, 206, 304].includes(q.status) ? q.status : 200;
    const app = new BareJS();
    if (c.small) app.use(compress({ minSize: 1, encodings: ['gzip'] }));
    if (c.by === 'static') app.use(staticFile(root));
    else app.all('/a.txt', (ctx: any) => file(c.by === 'root' ? 'a.txt' : join(root, 'a.txt'), { request: ctx.req, status, ...(c.by === 'root' ? { root } : {}), ...(tag ? { headers: { etag: tag } } : {}) }));
    const method = q.method === 'HEAD' || q.method === 'POST' ? q.method : 'GET';
    const headers: Record<string, string> = {};
    const range = headerSafe(q.range).replace(/[^\x20-\x7e]/g, '');
    const ifRange = headerSafe(q.ifRange).replace(/[^\x20-\x7e]/g, '');
    if (c.small) headers['accept-encoding'] = 'gzip';
    if (range) headers.range = range;
    if (ifRange) headers['if-range'] = ifRange;
    const res: Response = await app.fetch(req('/a.txt', { method, headers }));
    const about = { by: c.by, ...q, method, got: res.status, contentRange: res.headers.get('content-range') };
    // A 416 does not have to name the version
    const own = c.by === 'static' ? res.headers.get('etag') ?? '' : tag;
    const body = Buffer.from(await res.arrayBuffer()).toString();
    if (c.by === 'static' && method === 'POST') { seen.push('no-post'); continue; }
    if (res.status === 206) {
      const [, from, to] = /^bytes (\d+)-(\d+)\//.exec(res.headers.get('content-range') ?? '') ?? [];
      if (method === 'GET' && (from === undefined || body !== TEXT.slice(Number(from), Number(to) + 1))) fail('range: the part is not what Content-Range says', { ...about, body });
    }
    if (res.status === 206 || res.status === 416) {
      if (!range) fail('range: a part of the file without a Range header', about);
      // HEAD may tell what GET would do. For every other method, Range has no meaning
      if (method !== 'GET' && method !== 'HEAD') fail('range: Range is followed for a method that is not GET', about);
      if (c.by !== 'static' && status !== 200) fail('range: Range replaces the status of a reply that is not 200', about);
      if (ifRange && (ifRange !== own || !/^"[^"]*"$/.test(own))) fail('range: a part is sent although If-Range names another version', about);
    } else if (res.status !== (c.by === 'static' ? 200 : status)) fail('range: another status than the one that was asked for', about);
    seen.push(`${c.by} ${method} ${res.status} ${ifRange ? 'if' : ''}`);
  }
  return seen;
};

// ── Accept-Encoding (RFC 9110, 12.5.3) ───────────────────────────────────────────────────────────────────────────────
const BIG = 'compress me '.repeat(400);
const acceptRun = async (c: AcceptCase, t: Target): Promise<string[]> => {
  const { BareJS, compress, staticFile } = await t.lib();
  const names = new Map<string, number>();
  const parts: string[] = [];
  for (const { name, q, space, upper } of c.codings) {
    // The standard does not say what a repeated name means
    if (names.has(name) || !/^[a-z*-]+$/.test(name)) continue;
    const valid = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(q);
    names.set(name, valid ? Number(q) : 1);
    const s = space.replace(/[^ \t]/g, '');
    parts.push(`${upper ? name.toUpperCase() : name}${valid ? `${s};${s}${upper ? 'Q' : 'q'}=${q}` : ''}${s}`);
  }
  const accept = parts.join(',').trim();
  const q = (name: string): number => names.get(name) ?? (name === 'identity' ? names.get('*') === 0 ? 0 : 1 : names.get('*') ?? 0);
  const app = new BareJS();
  const offers = [...new Set(c.offers)].filter((o) => o === 'br' || o === 'gzip');
  if (offers.length === 0) offers.push('gzip');
  if (c.by === 'compress') app.use(compress({ encodings: offers })).get('/a.txt', (ctx: any) => ctx.text(BIG));
  else {
    const root = folder(t);
    writeFileSync(join(root, 'a.txt'), BIG);
    for (const o of offers) writeFileSync(join(root, `a.txt.${o === 'br' ? 'br' : 'gz'}`), o);
    app.use(staticFile(root, { precompressed: true }));
  }
  const res: Response = await app.fetch(req('/a.txt', { headers: { 'accept-encoding': accept } }));
  const used = res.headers.get('content-encoding') ?? 'identity';
  const body = Buffer.from(await res.arrayBuffer());
  const about = { by: c.by, accept, offers, used };
  if (used !== 'identity' && !offers.includes(used)) fail('accept-encoding: an encoding that is not offered', about);
  if (used !== 'identity' && q(used) === 0) fail('accept-encoding: an encoding that the client refuses', about);
  if (used === 'identity') {
    // Sending more than needed is allowed, but not when the client refuses it and takes something else
    if (q('identity') === 0 && offers.some((o) => q(o) > 0)) fail('accept-encoding: plain text for a client that refuses it', about);
    if (offers.some((o) => names.has(o) && q(o) === 1) && !names.has('identity')) fail('accept-encoding: no compression although the client takes it', about);
  } else {
    if (offers.some((o) => q(o) > q(used))) fail('accept-encoding: not the encoding that the client likes best', about);
    if (!/accept-encoding|\*/i.test(res.headers.get('vary') ?? '')) fail('accept-encoding: no Vary on a compressed reply', about);
    if (c.by === 'compress' && (used === 'br' ? brotliDecompressSync(body) : gunzipSync(body)).toString() !== BIG) fail('accept-encoding: the body is not what the header says', about);
  }
  return [`${c.by} ${used} ${names.size}`];
};

// ── An app that has answered others gives the same answer as a new one, and Vary keeps every name ─────────────────────
const ORIGINS = ['', 'http://a.test', 'http://b.test', 'http://a.test.evil', 'null', 'http://sub.a.test:81', 'http://A.test'];
const ALLOWED: Record<string, { make: () => unknown; takes: (o: string) => boolean }> = {
  corslist: { make: () => ['http://a.test', 'http://b.test'], takes: (o) => o === 'http://a.test' || o === 'http://b.test' },
  corsone: { make: () => 'http://a.test', takes: () => true },
  corsg: { make: () => /^http:\/\/(sub\.)?a\.test(:\d+)?$/g, takes: (o) => /^http:\/\/(sub\.)?a\.test(:\d+)?$/.test(o) },
  corsy: { make: () => /http:\/\/b\.test$/y, takes: (o) => o === 'http://b.test' },
  corsfn: { make: () => (o: string) => o.endsWith('b.test'), takes: (o) => o.endsWith('b.test') }
};
const stateRun = async (c: StateCase, t: Target): Promise<string[]> => {
  const { BareJS, cors, compress, etag, securityHeaders } = await t.lib();
  const wanted = new Set<string>();
  const replies = c.replies.map((x, i) => ({ ...x, path: `/${i}`, status: [200, 201, 404, 409, 500].includes(x.status) ? x.status : 200, vary: x.vary.replace(/[^a-z-]/gi, '') }));
  const onlyCors = c.mws.filter((m) => ALLOWED[m]);
  const mws = c.mws.filter((m) => !ALLOWED[m] || m === onlyCors[0]);
  const build = () => {
    const app = new BareJS();
    const fixed = Object.freeze({ fixed: true });
    const empty = new Response(null, { status: 204 });
    const problem = Object.assign(new Error('one for all'), { status: 409 });
    for (const m of mws) {
      if (ALLOWED[m]) app.use(cors({ origin: ALLOWED[m]!.make(), credentials: true }));
      else if (m === 'compress') app.use(compress({ minSize: 10, encodings: ['gzip'] }));
      else if (m === 'etag') app.use(etag());
      else if (m === 'security') app.use(securityHeaders());
      else if (m === 'lang') { wanted.add('accept-language'); app.use((ctx: any, next: any) => { ctx.setHeader('Vary', 'Accept-Language'); return next(); }); }
      else if (m === 'onerror') app.onError((err: any, ctx: any) => ctx.status(err.status ?? 500).setHeader('x-error', 'yes').json({ failed: true }));
    }
    for (const r of replies) app.get(r.path, (ctx: any) => {
      const headers: Record<string, string> = r.vary ? { vary: r.vary } : {};
      if (r.vary && !['response', 'shared', 'throw', 'throwone'].includes(r.how)) ctx.setHeader('vary', r.vary);
      if (['json', 'object', 'text', 'fixed'].includes(r.how) && r.status !== 200) ctx.status(r.status);
      switch (r.how) {
        case 'response': return new Response('a response that is long enough', { status: r.status, headers });
        case 'shared': return empty;
        case 'throw': throw new Error('thrown');
        case 'throwone': throw problem;
        case 'fixed': return fixed;
        case 'text': return 'a text that is long enough';
        case 'object': return { a: 'an object that is long enough' };
        case 'cookie': return ctx.setCookie('sid', 'secret').json({ a: 1 });
        default: return ctx.json({ a: 'some JSON that is long enough' });
      }
    });
    return app;
  };
  const tags = new Map<string, string>();
  const ask = async (app: any, q: StateCase['calls'][number], tag?: string) => {
    const path = q.at < replies.length ? `/${q.at}` : '/missing';
    const headers: Record<string, string> = { 'accept-encoding': 'gzip' };
    if (ORIGINS.includes(q.origin) && q.origin) headers.origin = q.origin;
    if (tag) headers['if-none-match'] = tag;
    const res: Response = await app.fetch(req(path, { method: q.method, headers }));
    const body = Buffer.from(await res.arrayBuffer());
    return { path, res, all: JSON.stringify([res.status, [...res.headers].filter(([k]) => k !== 'date').sort(), body.toString('base64')]) };
  };
  const used = build();
  const seen: string[] = [];
  for (const [i, q] of c.calls.entries()) {
    const tag = q.inm ? tags.get(String(q.at)) : undefined;
    const old = await ask(used, q, tag);
    const fresh = await ask(build(), q, tag);
    const about = { mws, asked: q, reply: replies[q.at], before: i, used: old.all.slice(0, 500), fresh: fresh.all.slice(0, 500) };
    if (old.all !== fresh.all) fail('state: an answer depends on earlier requests', about);
    const own = old.res.headers.get('etag');
    if (own) tags.set(String(q.at), own);
    seen.push(`${old.res.status} ${replies[q.at]?.how}`);
    // Middleware does not run when no route matches
    if ((q.method !== 'GET' && q.method !== 'HEAD') || replies[q.at] === undefined) continue;
    const vary = (old.res.headers.get('vary') ?? '').toLowerCase().split(',').map((v) => v.trim());
    const r = replies[q.at];
    const names = [...wanted, ...(r?.vary && !['shared', 'throw', 'throwone'].includes(r.how) ? [r.vary.toLowerCase()] : []), ...(onlyCors[0] ? ['origin'] : [])];
    if (!vary.includes('*')) for (const name of names) if (!vary.includes(name)) fail('state: Vary loses a name', { ...about, name });
    if (onlyCors[0]) {
      const got = old.res.headers.get('access-control-allow-origin');
      const takes = q.origin !== '' && ORIGINS.includes(q.origin) && ALLOWED[onlyCors[0]]!.takes(q.origin);
      const want = onlyCors[0] === 'corsone' ? 'http://a.test' : takes ? q.origin : null;
      if (got !== want) fail('state: cors() allows another origin than the option says', { ...about, got, want });
    }
  }
  return seen;
};

// ── Server-sent events: what a browser reads (HTML standard, 9.2.6) ──────────────────────────────────────────────────
interface Got { data: string; event: string; id: string; retry?: number }
const readEvents = (raw: string): Got[] => {
  const out: Got[] = [];
  let data = ''; let event = ''; let id = ''; let retry: number | undefined;
  const lines = raw.replace(/^\ufeff/, '').split(/\r\n|\r|\n/);
  lines.pop();
  for (const line of lines) {
    if (line === '') {
      if (data !== '') out.push({ data: data.slice(0, -1), event: event || 'message', id, ...(retry === undefined ? {} : { retry }) });
      data = ''; event = ''; retry = undefined;
      continue;
    }
    if (line.startsWith(':')) continue;
    const at = line.indexOf(':');
    const name = at === -1 ? line : line.slice(0, at);
    const value = at === -1 ? '' : line.slice(at + 1).replace(/^ /, '');
    if (name === 'data') data += value + '\n';
    else if (name === 'event') event = value;
    else if (name === 'id' && !value.includes('\0')) id = value;
    else if (name === 'retry' && /^\d+$/.test(value)) retry = Number(value);
  }
  return out;
};
const oneBreak = (s: string): string => s.toWellFormed().replace(/\r\n|\r/g, '\n');
const noBreak = (s: string): string => s.replace(/[\r\n]/g, '').toWellFormed();
const sseRun = async (c: SseCase, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const app = new BareJS();
  const dataOf = (e: Ev): any => (e.json ? { v: e.data } : e.data);
  app.get('/', (ctx: any) => ctx.sse(c.via === 'send'
    ? async (send: any) => { for (const e of c.events) { send(dataOf(e), e.event, e.id); await null; } }
    : (async function* () { for (const { json, ...e } of c.events) yield { ...e, data: dataOf({ ...e, json }) }; })()));
  const raw = await (await app.fetch(req('/'))).text();
  let id = '';
  const want = c.events.map((e): Got => {
    if (e.id !== undefined && !e.id.includes('\0')) id = noBreak(e.id);
    return {
      data: e.json ? JSON.stringify({ v: e.data }) : oneBreak(e.data), event: noBreak(e.event ?? '') || 'message', id,
      ...(c.via === 'iterator' && e.retry !== undefined ? { retry: Math.max(0, Math.floor(e.retry)) } : {})
    };
  });
  const got = readEvents(raw);
  if (JSON.stringify(got) !== JSON.stringify(want)) fail('sse: a browser reads other events than were sent', { raw: raw.slice(0, 500), got, want });
  return [`${c.via} ${c.events.length}`];
};
const sseClientRun = async (c: ReadCase, t: Target): Promise<string[]> => {
  const { bareClient } = await t.lib('client');
  const end = (i: number) => { const e = c.ends[i % Math.max(1, c.ends.length)]; return e === '\r' || e === '\r\n' ? e : '\n'; };
  let raw = c.bom ? '\ufeff' : '';
  let n = 0;
  const line = (s: string) => { raw += s + end(n++); };
  c.events.forEach((e, i) => {
    const extra = c.extra[i];
    if (extra !== undefined) line(`:${noBreak(extra)}`);
    if (e.event !== undefined) line(`event: ${noBreak(e.event)}`);
    if (e.id !== undefined) line(`id:${noBreak(e.id)}`);
    for (const part of (e.json ? JSON.stringify({ v: e.data }) : `t${oneBreak(e.data)}`).split('\n')) line(`data: ${part}`);
    line('');
  });
  // `\r` and `\n` from two lines are one line end. The last event is always complete: what an unfinished one means is left open
  raw += '\n\n';
  const bytes = new TextEncoder().encode(raw);
  const pieces: Uint8Array[] = [];
  for (let at = 0, turn = 0; at < bytes.length;) {
    const size = c.cuts.length === 0 || turn > 400 ? bytes.length : Math.max(1, c.cuts[turn++ % c.cuts.length]!);
    pieces.push(bytes.slice(at, at + size));
    at += size;
  }
  let sent = raw;
  if ('Deno' in globalThis) {
    // The TextDecoder of Deno itself drops U+FEFF at the start of any piece, and not only at the start of the text
    const plain = new TextDecoder();
    sent = pieces.map((p) => plain.decode(p, { stream: true })).join('') + plain.decode();
  }
  const want = readEvents(sent).map((e) => { try { return JSON.parse(e.data); } catch { return e.data; } });
  let next = 0;
  const body = new ReadableStream<Uint8Array>({ pull(k) {
    if (next >= pieces.length) return k.close();
    k.enqueue(pieces[next++]!);
  } });
  const got: unknown[] = [];
  const { data } = await bareClient({ fetch: () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) }).safe.get('/');
  for await (const x of data) got.push(x);
  if (JSON.stringify(got) !== JSON.stringify(want)) fail('sse: the client reads other events than a browser', { raw: raw.slice(0, 500), got, want });
  return [`${c.bom} ${[...new Set(c.ends)].sort().join().length} ${c.events.length}`];
};

// ── Names of routes that are also names in JavaScript ────────────────────────────────────────────────────────────────
const WORDS = ['get', 'post', 'put', 'patch', 'delete', 'subscribe', 'name', 'length', 'call', 'apply', 'bind', 'toString', 'constructor', 'prototype', 'arguments', 'caller', 'valueOf', 'hasOwnProperty', '__proto__', 'users', 'api', 'v1', 'params', 'query', 'body'];
const rpcRun = async (c: RpcCase, t: Target): Promise<string[]> => {
  const { bareRpc } = await t.lib('client');
  for (const p of c.paths) {
    const words = p.words.filter((w) => WORDS.includes(w));
    const verb = ['get', 'post', 'put', 'patch', 'delete'].includes(p.verb) ? p.verb : 'get';
    if (words.length === 0) continue;
    let path = 'nothing';
    const api = bareRpc({ fetch: (r: Request) => { path = `${r.method.toLowerCase()} ${new URL(r.url).pathname}`; return new Response('ok'); } });
    let threw = '';
    try { let node: any = api; for (const w of words) node = node[w]; await node[verb](); } catch (err: any) { threw = String(err?.message ?? err); }
    if (path !== `${verb} /${words.join('/')}`) fail('rpc: a route cannot be called by its name', { call: `api.${words.join('.')}.${verb}()`, path, threw });
  }
  return [`${c.paths.length}`];
};

// ── Prometheus text format 0.0.4 ─────────────────────────────────────────────────────────────────────────────────────
const metricsRun = async (c: MetricsCase, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { metrics } = await t.lib('metrics');
  const m = metrics({ prefix: c.prefix });
  const values = new Set<string>();
  const used = new Set<string>();
  for (const [i, x] of c.items.entries()) {
    const n = Number.isFinite(x.n) ? Math.abs(x.n) : 1;
    const labels: Record<string, string> = {};
    for (const { k, v } of x.labels) {
      // Two labels that get the same name in the output are a mistake of the app
      const as = `${i} ${k.replace(/\W/g, '').replace(/^[_\d]+/, '')}`;
      if (!used.has(as)) { labels[k] = v; used.add(as); }
    }
    // One name for a counter and a gauge is a mistake of the app
    const name = `${x.name}_${x.gauge ? 'g' : 'c'}${i}`;
    if (x.gauge) m.setGauge(name, x.help, n, labels); else m.incCounter(name, x.help, labels, n);
    for (const v of Object.values(labels)) values.add(v.replaceAll('\r', '\\r').toWellFormed());
  }
  const app = new BareJS();
  app.use(m);
  app.get('/p/:x', () => 'x');
  await app.fetch(req('/p/a%22b%5C'));
  const raw = await (await app.fetch(req('/metrics'))).text();
  const read = new Set<string>();
  const families = new Set<string>();
  for (const line of raw.split('\n')) {
    if (line === '') continue;
    const bad = (why: string) => fail(`metrics: ${why}`, { line, prefix: c.prefix });
    const meta = /^# (HELP|TYPE) (\S+) ?(.*)$/s.exec(line);
    if (meta) {
      if (!/^[a-zA-Z_:][\w:]*$/.test(meta[2]!)) bad('a name that Prometheus refuses');
      if (families.has(`${meta[1]} ${meta[2]}`)) bad('a metric is described twice');
      families.add(`${meta[1]} ${meta[2]}`);
      if (meta[1] === 'HELP' && !/^(?:[^\\]|\\[\\n])*$/s.test(meta[3]!)) bad('an escape that the format does not have');
      continue;
    }
    const name = /^[a-zA-Z_:][\w:]*/.exec(line)?.[0];
    if (!name) { bad('a line that is no metric'); continue; }
    let rest = line.slice(name.length);
    if (rest.startsWith('{')) {
      rest = rest.slice(1);
      for (let label = /^([a-zA-Z_]\w*)="((?:[^"\\]|\\.)*)"(,|\})/s.exec(rest); ; label = /^([a-zA-Z_]\w*)="((?:[^"\\]|\\.)*)"(,|\})/s.exec(rest)) {
        if (!label) { bad('labels that Prometheus refuses'); break; }
        if (/\\[^\\"n]/.test(label[2]!.replaceAll('\\\\', ''))) bad('an escape that the format does not have');
        read.add(label[2]!.replace(/\\(.)/gs, (_, x) => (x === 'n' ? '\n' : x)).toWellFormed());
        rest = rest.slice(label[0].length);
        if (label[3] === '}') break;
      }
    }
    if (!/^ (?:[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|[-+]?Inf(?:inity)?|NaN)$/i.test(rest)) bad('a value that is no number');
  }
  for (const v of values) if (!read.has(v)) fail('metrics: the value of a label is changed', { value: v, read: [...read].slice(0, 20) });
  return [`${c.items.length}`];
};

// ── The body of `ctx.req`, read in any order, as from a plain `Request` ──────────────────────────────────────────────
const READERS = ['text', 'json', 'arrayBuffer', 'bytes', 'blob', 'formData'];
const readAll = async (first: any, ops: string[], ctx?: any): Promise<string[]> => {
  const out: string[] = [];
  let r = first;
  let copy: any;
  for (const op of ops) {
    try {
      if (op === 'clone') { copy = r.clone(); out.push('cloned'); }
      else if (op === 'swap') { if (copy) [r, copy] = [copy, r]; }
      else if (op === 'used') out.push(String(r.bodyUsed));
      else if (op === 'jsonBody') out.push(ctx ? JSON.stringify(await ctx.jsonBody()) : 'none');
      else if (READERS.includes(op)) {
        const v = await r[op]();
        out.push(op === 'json' ? JSON.stringify(v)
          : op === 'text' ? v
            : op === 'formData' ? JSON.stringify(await Promise.all([...v].map(async ([k, x]: any) => [k, typeof x === 'string' ? x : [x.name, await x.text()]])))
              : Buffer.from(op === 'blob' ? await v.arrayBuffer() : v).toString('base64'));
      }
    } catch { out.push(`${op} fails`); }
  }
  return out;
};
const bodyRun = async (c: BodyCase, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const type = ['application/json', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=b'].includes(c.type) ? c.type : 'text/plain';
  const body = Buffer.from(c.body);
  const ops = c.ops.slice(0, 8);
  // Whether an empty body counts as read is up to the runtime
  if (body.length === 0) return ['empty'];
  const app = new BareJS();
  app.post('/', async (ctx: any) => ctx.json(await readAll(ctx.req, ops, ctx)));
  const port = await t.serve(app);
  const raw = rawRequest('POST', '/', [['Content-Type', type]], body);
  // A body that comes after the head takes another way through the server
  const cut = raw.length - body.length;
  const x = await exchange(port, c.late ? [raw.subarray(0, cut), raw.subarray(cut)] : [raw], ['POST'], { ms: 3000, ...(c.late ? { gap: 5 } : {}) });
  const one = () => req('/', { method: 'POST', headers: { 'content-type': type }, body });
  // `ctx.jsonBody()` has no plain form. With it, a server has to do the same as `app.fetch()`
  const want: string[] = ops.includes('jsonBody') ? await (await app.fetch(one())).json() : await readAll(one(), ops);
  const got = x.list[0] ? x.list[0].body.toString() : 'no answer';
  if (got !== JSON.stringify(want)) fail('body: ctx.req gives something else than a plain Request', { type, body: c.body, ops, got: got.slice(0, 400), want });
  if (header(x.list[0]!, 'content-type') === undefined) fail('body: a reply without a type', { got });
  return [want.map((w) => w.endsWith('fails')).join()];
};

// ── MCP resources ────────────────────────────────────────────────────────────────────────────────────────────────────
const mcpRun = async (c: McpCase, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { mcp } = await t.lib('mcp');
  const uris = [...new Set(c.uris.map((u) => u.toWellFormed()))].filter((u) => u !== '');
  const app = new BareJS();
  app.use(mcp({ path: '/mcp', resources: uris.map((uri, i) => ({ uri, name: `r${i}`, read: () => `content ${i}` })) }));
  const call = async (method: string, params: unknown): Promise<any> => {
    const res: Response = await app.fetch(req('/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    }));
    const raw = await res.text();
    return JSON.parse(raw.startsWith('{') ? raw : readEvents(raw)[0]?.data ?? 'null');
  };
  const list: string[] = uris.length > 0 ? (await call('resources/list', {})).result.resources.map((r: any) => r.uri) : [];
  if (JSON.stringify([...list].sort()) !== JSON.stringify([...uris].sort())) fail('mcp: resources/list changes the address of a resource', { uris, list });
  for (const uri of [...list, ...c.reads.map((u) => u.toWellFormed())]) {
    const answer = await call('resources/read', { uri });
    const i = uris.indexOf(uri);
    const got = answer?.result?.contents?.[0];
    if (i >= 0 ? got?.text !== `content ${i}` || got.uri !== uri : answer?.error === undefined) fail('mcp: resources/read gives another resource than the one that was named', { uri, uris, answer });
  }
  return [`${uris.length}`];
};

// ── Every `$ref` in the OpenAPI document leads somewhere ─────────────────────────────────────────────────────────────
const openapiRun = async (c: SpecCase, t: Target): Promise<string[]> => {
  const { BareJS, Type, Z, generateOpenAPISpec } = await t.lib();
  let n = 0;
  const zod = (s: Shape, self?: () => any): any => {
    const kids = s.of.map((k) => () => zod(k, self));
    switch (s.k) {
      case 'object': return Z.object(Object.fromEntries(kids.map((k, i) => [`k${i}`, k()])));
      case 'array': return Z.array(kids[0]?.() ?? Z.string());
      case 'twice': { const one = Z.object({ v: kids[0]?.() ?? Z.string() }); return Z.object({ a: one, b: one }); }
      case 'named': { const one = Z.object({ v: kids[0]?.() ?? Z.string() }); const named = typeof one.meta === 'function' ? one.meta({ id: `N${n++}` }) : one; return Z.object({ a: named, b: named }); }
      case 'tree': { const node: any = Z.object({ v: Z.string(), next: Z.lazy(() => Z.array(node)) }); return node; }
      default: return Z.string();
    }
  };
  const box = (s: Shape): any => {
    const kids = s.of.map(box);
    switch (s.k) {
      case 'object': case 'twice': case 'named': return Type.Object(Object.fromEntries(kids.map((k, i) => [`k${i}`, k])));
      case 'array': return Type.Array(kids[0] ?? Type.String());
      case 'tree': return Type.Recursive((This: any) => Type.Object({ v: Type.String(), next: Type.Array(This) }));
      default: return Type.String();
    }
  };
  const app = new BareJS();
  c.schemas.forEach((s, i) => {
    const one: Shape = { k: 'object', of: [s] };
    const schema = c.lib === 'zod' ? zod(one) : box(one);
    if (c.at === 'query') app.get(`/r${i}`, { query: schema }, () => 1);
    else app.post(`/r${i}`, { body: schema, response: schema }, () => 1);
  });
  const spec = JSON.parse(JSON.stringify(generateOpenAPISpec(app.routes, {})));
  const at = (root: any, pointer: string): any => pointer.split('/').slice(1).reduce((v, k) => v?.[decodeURIComponent(k).replaceAll('~1', '/').replaceAll('~0', '~')], root);
  let refs = 0;
  /** `base` is the closest schema with an `$id`: a `#/` starts there. */
  const walk = (v: any, base: any, ids: string[]) => {
    if (!v || typeof v !== 'object') return;
    if (typeof v.$id === 'string') { base = v; ids = [...ids, v.$id]; }
    if (typeof v.$ref === 'string') {
      refs++;
      const found = v.$ref === '#' ? base !== spec : v.$ref.startsWith('#/') ? at(base, v.$ref) !== undefined : ids.includes(v.$ref);
      if (!found) fail('openapi: a $ref leads nowhere', { ref: v.$ref, lib: c.lib, schemas: c.schemas });
    }
    for (const one of Object.values(v)) walk(one, base, ids);
  };
  walk(spec, spec, []);
  return [`${c.lib} ${c.at} ${Math.min(refs, 5)}`];
};

// ── The type of a file comes from the end of its name ────────────────────────────────────────────────────────────────
const ENDS: Record<string, RegExp> = { html: /^text\/html/, css: /^text\/css/, js: /javascript/, mjs: /javascript/, json: /^application\/json/, svg: /^image\/svg\+xml/, png: /^image\/png/, wasm: /^application\/wasm/, txt: /^text\/plain/, pdf: /^application\/pdf/ };
const typeRun = async (c: TypeCase, t: Target): Promise<string[]> => {
  const { BareJS, file, staticFile } = await t.lib();
  const root = folder(t);
  mkdirSync(join(root, 'd'));
  const app = new BareJS();
  app.get('/f/:name', (ctx: any) => file(ctx.params.name, { root: join(root, 'd'), download: ctx.query.save === '1' }));
  app.use(staticFile(root));
  const seen: string[] = [];
  for (const raw of c.names) {
    const name = raw.replace(/[^\w .%#+()';=,&@$!-]/g, '').slice(0, 60).replace(/^[. ]+/, '');
    if (!name || /[. ]$/.test(name)) continue;
    writeFileSync(join(root, 'd', name), 'x');
    const end = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
    for (const path of [`/d/${encodeURIComponent(name)}`, `/f/${encodeURIComponent(name)}?save=1`]) {
      const res: Response = await app.fetch(req(path));
      const type = res.headers.get('content-type');
      const about = { path, status: res.status, type };
      await res.arrayBuffer();
      if (res.status !== 200) fail('type: a file is not found by its name', about);
      if (type !== null && !/^[\w.+-]+\/[\w.+-]+(?:; ?[\w-]+=[\w-]+)*$/.test(type)) fail('type: Content-Type is not a type', about);
      if (Object.hasOwn(ENDS, end) && !ENDS[end]!.test(type ?? '')) fail('type: a known file has the wrong type', about);
      const as = res.headers.get('content-disposition');
      if (path.startsWith('/f/') && as !== `attachment; filename="${name}"`) fail('type: the name of a download is changed', { ...about, as });
    }
    seen.push(end);
  }
  return seen;
};

// ── Random cases ─────────────────────────────────────────────────────────────────────────────────────────────────────
const TAGS = ['"v2"', 'W/"v2"', '"v1"', 'W/"v1"', '', '"a,b"'];
const event = (r: Rng): Ev => ({ data: text(r), json: r.bool(0.3), ...(r.bool(0.4) ? { event: text(r, 6) } : {}), ...(r.bool(0.4) ? { id: text(r, 6) } : {}), ...(r.bool(0.3) ? { retry: r.pick([0, 1, 2.5, -1, 3000]) } : {}) });
const shape = (r: Rng, depth = 2): Shape => (depth === 0 ? { k: 'string', of: [] } : { k: r.pick(['object', 'array', 'twice', 'named', 'tree', 'string']), of: list(r, 0, 2, () => shape(r, depth - 1)) });
const list = <T>(r: Rng, min: number, max: number, make: () => T): T[] => Array.from({ length: r.int(min, max) }, make);
const make: Record<Case['kind'], (r: Rng) => Case> = {
  range: (r) => ({ kind: 'range', by: r.pick(['file', 'root', 'static']), small: r.bool(0.3), asks: list(r, 1, 4, () => ({
    method: r.pick(['GET', 'GET', 'GET', 'HEAD', 'POST']), status: r.pick([200, 200, 200, 404, 201]), tag: r.pick(TAGS), ifRange: r.bool(0.5) ? r.pick([...TAGS, 'Sat, 01 Jan 2000 00:00:00 GMT', 'x']) : '',
    range: r.pick([`bytes=${r.int(0, 50)}-${r.int(0, 50)}`, `bytes=${r.int(0, 50)}-`, `bytes=-${r.int(0, 50)}`, 'bytes=0-1,3-4', 'bytes=+1-2', 'bytes=1-1x', 'items=0-1', '', `bytes=${text(r, 6)}`])
  })) }),
  accept: (r) => ({ kind: 'accept', by: r.pick(['compress', 'static']), offers: r.shuffle(['br', 'gzip']).slice(0, r.int(1, 2)), codings: list(r, 1, 5, () => ({
    name: r.pick(['gzip', 'gzip', 'br', 'br', 'identity', '*', 'deflate', 'zstd', 'x-other']), q: r.pick(['', '', '0', '0.', '0.0', '0.000', '0.001', '0.5', '0.9', '1', '1.', '1.000']), space: r.pick(['', '', ' ', '\t', '  ']), upper: r.bool(0.2)
  })) }),
  state: (r) => ({ kind: 'state', mws: r.shuffle([r.pick(Object.keys(ALLOWED)), 'compress', 'etag', 'security', 'lang', 'onerror']).slice(0, r.int(1, 6)),
    replies: list(r, 1, 4, () => ({ path: '', how: r.pick(['json', 'object', 'text', 'fixed', 'response', 'shared', 'throw', 'throwone', 'cookie']), status: r.pick([200, 200, 201, 404, 409, 500]), vary: r.pick(['', '', 'X-A', 'accept-language', 'Origin']) })),
    calls: list(r, 2, 8, () => ({ at: r.int(0, 4), method: r.pick(['GET', 'GET', 'GET', 'HEAD', 'OPTIONS', 'POST']), origin: r.pick(ORIGINS), inm: r.bool(0.3) })) }),
  sse: (r) => ({ kind: 'sse', via: r.pick(['send', 'iterator']), events: list(r, 1, 5, () => event(r)) }),
  sseclient: (r) => ({ kind: 'sseclient', events: list(r, 1, 5, () => event(r)), ends: list(r, 1, 4, () => r.pick(['\n', '\r\n', '\r'])), extra: list(r, 0, 3, () => text(r, 6)), bom: r.bool(0.2), cuts: list(r, 0, 4, () => r.int(1, 9)) }),
  rpc: (r) => ({ kind: 'rpc', paths: list(r, 1, 4, () => ({ words: list(r, 1, 4, () => r.pick(WORDS)), verb: r.pick(['get', 'post', 'put', 'patch', 'delete']) })) }),
  metrics: (r) => ({ kind: 'metrics', prefix: r.pick(['', 'app_', 'a-b', '1x', text(r, 6)]), items: list(r, 1, 4, () => ({ gauge: r.bool(), name: r.pick(['jobs', 'a.b', '9', text(r, 6)]), help: text(r), labels: list(r, 0, 3, () => ({ k: r.pick(['path', 'a-b', text(r, 4)]), v: text(r) })), n: r.pick([0, 1, 2.5, 1e21, 1e-9]) })) }),
  body: (r) => {
    const type = r.pick(['application/json', 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=b']);
    const body = type.startsWith('multipart') ? `--b\r\nContent-Disposition: form-data; name="a"${r.bool() ? '; filename="f.txt"' : ''}\r\n\r\n${r.string(4)}\r\n--b--\r\n` : type.endsWith('json') ? JSON.stringify({ a: r.string(3) }) : 'a=1&b=2';
    return { kind: 'body', type, body: r.bool(0.1) ? '' : body, ops: list(r, 1, 6, () => r.pick([...READERS, ...READERS, 'jsonBody', 'jsonBody', 'clone', 'clone', 'swap', 'used'])), late: r.bool() };
  },
  mcp: (r) => {
    const uri = () => r.pick(['file:///a b.txt', 'file:///a%20b.txt', 'HTTP://A.test', 'http://a.test/', 'http://a.test:80/', 'x:../y', 'file:///ລາວ', 'file:///%E0%BA%A5', '__proto__', 'constructor', 'a', `file:///${text(r)}`, text(r)]);
    return { kind: 'mcp', uris: list(r, 0, 5, uri), reads: list(r, 0, 3, uri) };
  },
  openapi: (r) => ({ kind: 'openapi', lib: r.pick(['zod', 'zod', 'typebox']), at: r.pick(['body', 'body', 'query']), schemas: list(r, 1, 3, () => shape(r)) }),
  type: (r) => ({ kind: 'type', names: list(r, 1, 4, () => `${r.bool(0.2) ? text(r, 6) : r.string(r.int(1, 4))}${r.pick(['', '.'])}${r.pick([...Object.keys(ENDS), 'HTML', 'Js', 'PNG', 'constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty', 'bin', 'x', ''])}`) })
};
const runs: Record<Case['kind'], (c: any, t: Target) => Promise<string[]>> = {
  range: rangeRun, accept: acceptRun, state: stateRun, sse: sseRun, sseclient: sseClientRun, rpc: rpcRun, metrics: metricsRun, body: bodyRun, mcp: mcpRun, openapi: openapiRun, type: typeRun
};
const KINDS = Object.keys(make) as Array<Case['kind']>;

const area: Area<Case> = {
  id: 23,
  name: 'other-projects',
  title: 'Kinds of bugs that other frameworks had',
  engines: ['bun', 'http', 'uws'],
  free: ['range', 'data', 'event', 'id', 'extra', 'prefix', 'name', 'names', 'help', 'v', 'body', 'uris', 'reads', 'cuts'],
  seeds: [
    { kind: 'range', by: 'file', small: true, asks: [{ method: 'GET', status: 200, tag: '"v2"', range: 'bytes=0-3', ifRange: '"v2"' }] },
    { kind: 'accept', by: 'compress', offers: ['br', 'gzip'], codings: [{ name: 'gzip', q: '1', space: '', upper: false }] },
    { kind: 'state', mws: ['corsg', 'etag'], replies: [{ path: '', how: 'json', status: 200, vary: '' }], calls: [{ at: 0, method: 'GET', origin: 'http://a.test', inm: false }, { at: 0, method: 'GET', origin: 'http://a.test', inm: true }] },
    { kind: 'sse', via: 'iterator', events: [{ data: 'a\rb', json: false, event: 'x\ny', id: '1', retry: 0 }] },
    { kind: 'sseclient', events: [{ data: 'a\nb', json: false }], ends: ['\n'], extra: [''], bom: false, cuts: [1] },
    { kind: 'rpc', paths: [{ words: ['api', 'post', 'users'], verb: 'get' }] },
    { kind: 'metrics', prefix: 'app_', items: [{ gauge: false, name: 'jobs', help: 'Jobs', labels: [{ k: 'path', v: 'a"b\\c\nd' }], n: 1 }] },
    { kind: 'body', type: 'application/json', body: '{"a":1}', ops: ['clone', 'text', 'swap', 'json', 'used'], late: true },
    { kind: 'mcp', uris: ['file:///a b.txt', 'http://a.test'], reads: ['http://a.test/'] },
    { kind: 'openapi', lib: 'typebox', at: 'body', schemas: [{ k: 'tree', of: [] }] },
    { kind: 'type', names: ['a.HTML', 'a.constructor', 'a'] }
  ],
  gen: (r) => make[r.pick(KINDS)](r),
  run: (c, t) => runs[c.kind](c, t).then((seen) => seen.map((s) => `${c.kind} ${s}`))
};
export default area;
