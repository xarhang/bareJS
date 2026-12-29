/** Client address, rate limit buckets, Host and redirect, and the serverless adapters: compared with a model of the documented rules. */
import net from 'node:net';
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area } from '../core.ts';
import { exchange, header, headerSafe, rawRequest } from '../net.ts';

interface H { name: string; value: string }
type How = 'string' | 'ip' | 'deno' | 'bun' | 'none' | 'cf' | 'pages' | 'pages-cf' | 'netlify' | 'vercel' | 'net';
type Where = 'handler' | 'async' | 'mw' | 'routemw' | 'error' | 'notfound' | 'derive' | 'defer';
type Trust = 'off' | 'all' | 'list';
interface IpCase { kind: 'ip'; app: 'bare' | 'edge'; how: How; where: Where; trust: Trust; rules: string[]; reqs: Array<{ peer: string; last: number; method: string; headers: H[]; gone: boolean }> }
interface RateCase { kind: 'rate'; app: 'bare' | 'edge'; net: boolean; hop: 'direct' | 'proxy' | 'all'; max: number; maxEntries: number; store: 'none' | 'memory' | 'redis'; scope: 'use' | 'route'; clients: Array<{ addr: string }>; hits: Array<{ client: number; spell: number; method: string; fake: string; times: number; later: boolean }> }
interface LambdaCase { kind: 'lambda'; via: 'v1' | 'v2' | 'alb' | 'albmulti'; app: 'bare' | 'edge'; method: string; segs: string[]; query: Array<{ k: string; v: string }>; headers: H[]; jar: string[]; body: string; bin: boolean; source: string; spoof: string; proto: string; res: { status: number; type: string; text: string; bin: boolean; setCookies: number } }
interface HostCase { kind: 'host'; trust: Trust; host: string; fhost: string; fproto: string; location: string; use: boolean }
type Case = IpCase | RateCase | LambdaCase | HostCase;

const ascii = (s: string): string => headerSafe(s).replace(/[^\x20-\x7e]/g, '').trim();

// ---- the model: every address is one 128-bit number, and IPv4 is ::ffff:a.b.c.d
const V4 = 0xffffn << 32n;
const num = (addr: string): bigint | null => {
  if (net.isIPv4(addr)) return V4 | addr.split('.').reduce((n, p) => (n << 8n) | BigInt(p), 0n);
  if (addr.includes('%') || !net.isIPv6(addr)) return null;
  const [l, r] = new URL(`http://[${addr}]`).hostname.slice(1, -1).split('::') as [string, string?];
  const left = l ? l.split(':') : [];
  const right = r ? r.split(':') : [];
  return [...left, ...Array(r === undefined ? 0 : 8 - left.length - right.length).fill('0'), ...right].reduce((n, g) => (n << 16n) | BigInt(`0x${g}`), 0n);
};
const inRules = (raw: string, rules: string[]): boolean => {
  const addr = raw.trim().toLowerCase();
  const n = num(addr);
  return addr !== '' && rules.some((x) => {
    const rule = x.trim().toLowerCase();
    if (rule === addr) return true;
    const [base, bits, ...more] = rule.split('/') as [string, string?];
    const b = num(base);
    if (n === null || b === null || more.length > 0) return false;
    if (bits === undefined) return b === n;
    const v4 = net.isIPv4(base);
    if (!(v4 ? /^\d{1,2}$/ : /^\d{1,3}$/).test(bits) || Number(bits) > (v4 ? 32 : 128)) return false;
    const drop = BigInt(128 - Number(bits) - (v4 ? 96 : 0));
    return b >> drop === n >> drop;
  });
};
const noPort = (s: string): string => {
  const m = /^\[([^\]%]+)\](?::\d{1,5})?$/.exec(s);
  if (m) return net.isIPv6(m[1]!) ? m[1]! : s;
  const v4 = /^([\d.]+):\d{1,5}$/.exec(s);
  return v4 && net.isIPv4(v4[1]!) ? v4[1]! : s;
};
const same = (a: string, b: string): boolean => a === b || (num(a) !== null && num(a) === num(b));

/** `peer` is the address of the connection. Headers count only when it is a trusted proxy. */
const clientOf = (peer: string, trust: Trust, rules: string[], headers: H[], app: string, onCloudflare: boolean): string => {
  const get = (name: string) => headers.filter((h) => h.name.toLowerCase() === name).map((h) => h.value).join(', ').trim();
  if (trust === 'off' || (trust === 'list' && !inRules(peer, rules)) || (trust === 'all' && onCloudflare)) return peer;
  const list = get('x-forwarded-for').split(',').map((s) => noPort(s.trim())).filter(Boolean);
  if (list.length > 0) return trust === 'all' ? list[0]! : [...list].reverse().find((a) => !inRules(a, rules)) ?? list[0]!;
  const [a, b] = app === 'edge' ? ['cf-connecting-ip', 'x-real-ip'] : ['x-real-ip', 'cf-connecting-ip'];
  return noPort(get(a!) || get(b!)) || peer;
};

const setTrust = (app: any, trust: Trust, rules: string[]) => { if (trust !== 'off') app.trustProxy(trust === 'all' ? true : rules); };

const ipRun = async (c: IpCase, t: any): Promise<string[]> => {
  const useNet = c.how === 'net';
  const edge = !useNet && (c.app === 'edge' || ['cf', 'pages', 'pages-cf'].includes(c.how));
  const app = edge ? new (await t.lib('edge')).BareEdge() : new (await t.lib()).BareJS();
  setTrust(app, c.trust, c.rules);
  const notes: Record<string, string[]> = {};
  const note = (n: string, ip: any) => { (notes[n] ??= []).push(typeof ip === 'string' ? ip : `not a string: ${String(ip)}`); };
  const where = edge && c.where === 'derive' ? 'mw' : c.where;
  const peek = (ctx: any, next: any) => { note(ctx.query.n, ctx.ip); return next(); };
  let handler: any = (ctx: any) => ctx.text('k');
  if (where === 'handler') handler = (ctx: any) => { note(ctx.query.n, ctx.ip); return ctx.text('k'); };
  if (where === 'async') handler = async (ctx: any) => { await sleep(1); note(ctx.query.n, ctx.ip); return ctx.text('k'); };
  if (where === 'defer') handler = (ctx: any) => { ctx.defer(() => note(ctx.query.n, ctx.ip)); return ctx.text('k'); };
  if (where === 'error') { handler = () => { throw new Error('x'); }; app.onError((_: any, ctx: any) => { note(ctx.query.n, ctx.ip); return ctx.status(500).text('e'); }); }
  if (where === 'mw') app.use(peek);
  if (where === 'derive') app.derive((ctx: any) => { note(ctx.query.n, ctx.ip); return {}; });
  if (where === 'notfound') app.setNotFound((ctx: any) => { note(ctx.query.n, ctx.ip); return { status: 404 }; });
  const mws = where === 'routemw' ? [peek] : [];
  const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
  if (where !== 'notfound') for (const m of METHODS) app[m.toLowerCase()]('/ip', ...mws, handler);
  const port = useNet ? await t.serve(app) : 0;
  const seen: string[] = [];
  let i = 0;
  for (const q of c.reqs) {
    const n = String(i++);
    const method = [...METHODS, 'HEAD'].includes(q.method) ? q.method : 'GET';
    const headers = q.headers.map((h) => ({ name: h.name, value: ascii(h.value) })).filter((h) => h.value);
    let peer = ascii(q.peer);
    let onCloudflare = false;
    if (useNet) {
      peer = `127.0.0.${1 + (q.last % 250)}`;
      const raw = rawRequest(method, `/ip?n=${n}`, headers.map((h): [string, string] => [h.name, h.value]), ['GET', 'HEAD', 'OPTIONS'].includes(method) ? undefined : 'b');
      if (q.gone) {
        // Whether the address is still known when the handler asks is a race, so several clients leave
        for (let k = 0; k < 10; k++) await new Promise<void>((done) => { const s = net.connect({ port, host: '127.0.0.1', localAddress: peer }, () => { s.write(raw, () => { setTimeout(() => { s.resetAndDestroy(); done(); }, q.last % 2); }); }); s.on('error', () => done()); });
        await sleep(8);
      } else {
        const x = await exchange(port, [raw], [method], { localAddress: peer });
        if (!x.list[0]) fail('ip: no answer', { q, data: x.data.toString('latin1', 0, 200) });
      }
    } else {
      const hs = new Headers();
      for (const h of headers) hs.append(h.name, h.value);
      const req: any = new Request(`http://localhost/ip?n=${n}`, { method, headers: hs });
      const cfIp = headers.filter((h) => h.name === 'cf-connecting-ip').map((h) => h.value).join(', ');
      if (c.how === 'cf' || c.how === 'pages-cf') { req.cf = { colo: 'BKK' }; onCloudflare = cfIp !== ''; }
      if (onCloudflare) peer = cfIp;
      else if (['none', 'cf', 'pages', 'pages-cf'].includes(c.how)) peer = '';
      const src: any = { string: peer, ip: { ip: peer }, deno: { remoteAddr: { hostname: peer } }, bun: { requestIP: () => (peer ? { address: peer } : null) }, none: undefined, cf: {} }[c.how as string];
      if (c.how === 'pages' || c.how === 'pages-cf') await (await t.lib('cloudflare-pages')).handle(app)({ request: req, env: { DB: 1 }, waitUntil() {} } as any);
      else if (c.how === 'vercel') {
        // Vercel writes these headers itself, so a request without them has no known address
        hs.set('x-real-ip', peer);
        hs.set('x-forwarded-for', peer);
        for (const name of ['x-real-ip', 'x-forwarded-for']) { for (let i = headers.length - 1; i >= 0; i--) if (headers[i]!.name.toLowerCase() === name) headers.splice(i, 1); if (peer) headers.push({ name, value: peer }); }
        const waited: unknown[] = [];
        await (await t.lib('vercel')).handle(app)(new Request(`http://localhost/ip?n=${n}`, { method, headers: hs }), { waitUntil: (p: unknown) => waited.push(p) });
      } else if (c.how === 'netlify') await (await t.lib('netlify')).handle(app)(req, { ip: peer });
      else await app.fetch(req, src);
    }
    // Without any source of an address the documented value is 127.0.0.1. A client that already left may be 0.0.0.0.
    const unknown = '0.0.0.0';
    const list = notes[n] ?? [];
    seen.push(`ip:${c.how}:${where}:${c.trust}:${list.length === 0}:${list[0] === peer}:${method === 'HEAD'}`);
    if (list.length === 0) { if (!q.gone) fail('ip: the code that reads ctx.ip did not run', { how: c.how, where, method }); continue; }
    const from = peer || unknown;
    // `true` trusts whoever connects, also without a known address
    const rules = peer || c.how === 'bun' ? c.rules : [];
    const want = clientOf(from, c.trust, rules, headers, edge ? 'edge' : 'bare', onCloudflare);
    const got = list.find((ip) => !(same(ip, want) || (q.gone && (ip === '0.0.0.0' || same(ip, clientOf('0.0.0.0', c.trust, c.rules, headers, 'bare', false))))));
    if (got === undefined) continue;
    const detail = { got, want, peer: from, trust: c.trust === 'list' ? c.rules : c.trust, headers, how: c.how, where, method, gone: q.gone, app: edge ? 'edge' : 'bare' };
    const trusted = c.trust === 'all' ? !onCloudflare : c.trust === 'list' && inRules(from, rules);
    if (!trusted && !q.gone && headers.some((h) => h.value.includes(got))) fail(`ip: a client that is not a trusted proxy chooses its address (${onCloudflare || c.how === 'cf' ? 'Cloudflare' : edge ? 'edge' : 'bare'})`, detail);
    if (q.gone) fail('ip: wrong address after the client left', detail);
    if (method === 'HEAD') fail('ip: HEAD sees another address than GET', detail);
    if (trusted && same(got, noPort(got)) && noPort(got) !== got) fail('ip: port is part of the address', detail);
    fail(trusted ? 'ip: wrong address behind a trusted proxy' : `ip: wrong address of a direct client (${onCloudflare || c.how === 'cf' ? 'Cloudflare' : 'peer'})`, detail);
  }
  return seen;
};

/** The same address as different proxies and sockets write it. */
const SPELLINGS: Array<(a: string, i: number) => string> = [
  (a) => a,
  (a, i) => (net.isIPv4(a) ? `${a}:${1024 + i}` : `[${a}]:${1024 + i}`),
  (a) => (net.isIPv4(a) ? `::ffff:${a}` : a.toUpperCase()),
  (a, i) => (net.isIPv4(a) ? `[::ffff:${a}]:${1024 + i}` : `[${a}]`),
  (a) => (net.isIPv4(a) ? `::FFFF:${a}` : a.replace('::', ':0:0:').replace(/^(?!(?:[^:]*:){7})/, '')),
  // Another address of the same /64 belongs to the same IPv6 client
  (a, i) => (net.isIPv4(a) ? a : `${a}${i % 10}`)
];
/** IPv4 as it is, IPv6 by /64. */
const bucketOf = (addr: string): string => {
  const n = num(addr);
  return n === null ? addr : n >> 32n === 0xffffn ? `4:${n}` : `6:${n >> 64n}`;
};

const rateRun = async (c: RateCase, t: any): Promise<string[]> => {
  const edge = c.app === 'edge' && !c.net;
  const M = edge ? await t.lib('edge') : await t.lib();
  const app = edge ? new M.BareEdge() : new M.BareJS();
  const real = Date.now;
  let ahead = 0;
  Date.now = () => real() + ahead;
  t.cleanup(() => { Date.now = real; });
  const PROXY = c.net ? '127.0.0.1' : '10.0.0.1';
  if (c.hop !== 'direct') app.trustProxy(c.hop === 'all' ? true : [PROXY, '10.9.0.0/16']);
  let store: any;
  if (c.store === 'memory') { const s = await t.lib('store'); store = s.toRateLimitStore(s.memoryStore()); }
  if (c.store === 'redis') {
    const m = new Map<string, { n: number; end: number }>();
    const live = (k: string) => { const e = m.get(k); return e && e.end > Date.now() ? e : m.set(k, { n: 0, end: Infinity }).get(k)!; };
    store = M.redisStore({ incr: async (k: string) => ++live(k).n, pexpire: async (k: string, ms: number) => { live(k).end = Date.now() + ms; return 1; }, pttl: async () => 60_000, get: async () => null, set: async () => 'OK', del: async () => 1 });
  }
  const limit = M.rateLimit({ max: c.max, windowMs: 600_000, maxEntries: c.maxEntries, ...(store ? { store } : {}) });
  if (c.scope === 'use') app.use(limit);
  for (const m of ['get', 'post', 'delete']) app[m]('/x', ...(c.scope === 'route' ? [limit] : []), () => 'ok');
  const port = c.net ? await t.serve(app) : 0;
  const count = new Map<string, number>();
  const limited = new Set<string>();
  const ever = new Set<string>();
  /** What the limiter had counted at the last request of a client. */
  const usedBefore = new Map<string, number>();
  let last = '';
  let run = 0;
  let total = 0;
  const seen: string[] = [];
  for (const q of c.hits) {
    const addr = c.clients[q.client]?.addr;
    if (!addr || num(addr) === null) continue;
    // The window of every client is over
    if (q.later) { ahead += 600_001; count.clear(); limited.clear(); usedBefore.clear(); last = ''; }
    for (let i = 0; i < Math.min(q.times, 40); i++) {
      if (++total > (c.net ? 60 : 600)) return seen;
      const local = c.hop === 'direct' ? `127.0.0.${10 + q.client}` : PROXY;
      const direct = c.net ? local : addr;
      const spell = SPELLINGS[q.spell % SPELLINGS.length]!;
      let shown = spell(c.hop === 'direct' ? direct : addr, total);
      if (num(noPort(shown)) === null) shown = addr;
      // Sockets have no port in their address. A client can only put things in front of what the proxy adds.
      const peer = c.hop === 'direct' ? (num(shown) === null ? direct : shown) : PROXY;
      const fake = ascii(q.fake).replace(/,\s*$/, '');
      const xff = c.hop === 'direct' ? fake : c.hop === 'all' ? shown : fake ? `${fake}, ${shown}` : shown;
      const headers: Array<[string, string]> = xff ? [['X-Forwarded-For', xff]] : [];
      if (fake && !fake.includes(',')) headers.push(['X-Real-IP', fake], ['CF-Connecting-IP', fake], ['Forwarded', `for=${fake}`]);
      const method = ['GET', 'HEAD', 'POST', 'DELETE'].includes(q.method) ? q.method : 'GET';
      let status: number;
      let left: string | null | undefined;
      if (port) {
        const x = await exchange(port, [rawRequest(method, '/x', headers)], [method], { localAddress: local });
        if (!x.list[0]) fail('rate: no answer', { q });
        status = x.list[0]!.status;
        left = header(x.list[0]!, 'x-ratelimit-remaining');
      } else {
        const res: Response = await app.fetch(new Request('http://localhost/x', { method, headers }), edge ? { ip: peer } : peer);
        status = res.status;
        left = res.headers.get('x-ratelimit-remaining');
      }
      const id = bucketOf(noPort(c.net && c.hop === 'direct' ? local : c.hop === 'direct' ? peer : shown));
      const n = (count.get(id) ?? 0) + 1;
      const known = count.size;
      count.set(id, n);
      ever.add(id);
      run = id === last ? run + 1 : 1;
      last = id;
      const detail = { status, client: id, shown, peer, xff, method, request: n, inARow: run, max: c.max, maxEntries: c.maxEntries, clients: count.size, limited: limited.size, store: c.store, app: edge ? 'edge' : 'bare', net: c.net };
      seen.push(`rate:${status}:${c.store}:${c.hop}:${count.size > c.maxEntries}:${limited.size >= c.maxEntries}:${q.spell % SPELLINGS.length}`);
      if (status !== 200 && status !== 429) fail('rate: unexpected status', detail);
      const roomy = c.store !== 'none' || count.size <= c.maxEntries;
      // A full table drops the lowest count of 8 clients, and stops looking at a count of 1. So with at most 8 places and
      // an expired one among them, nobody may lose a count of 2 or more.
      const used = left === null || left === undefined || status !== 200 ? undefined : c.max - Number(left);
      const before = usedBefore.get(id) ?? 0;
      if (used !== undefined) usedBefore.set(id, used); else usedBefore.delete(id);
      if (roomy && c.store === 'none' && c.maxEntries <= 8 && ever.size > c.maxEntries && n > 1 && before >= 2 && used === 1) fail('rate: a live client is dropped while expired ones stay in the table', detail);
      if (status === 200 && limited.has(id)) fail(roomy ? 'rate: one client gets several buckets' : 'rate: a full table frees a limited client', detail);
      if (status === 200 && run > c.max) fail(roomy ? 'rate: one client gets several buckets' : 'rate: no limit while the table is full of limited clients', detail);
      if (roomy) {
        if (status === 200 && n > c.max && (c.store !== 'none' || ever.size <= c.maxEntries)) fail('rate: one client gets several buckets', detail);
        if (status === 429 && n <= c.max) fail('rate: a client is limited too early', detail);
        if (Number(left) !== Math.max(0, c.max - n) && ever.size <= c.maxEntries) fail('rate: X-RateLimit-Remaining is wrong', { ...detail, left });
      } else if (status === 429 && n === 1 && c.max > 0 && limited.size < Math.min(c.maxEntries, 32) && known >= c.maxEntries) fail('rate: a full table locks out new clients', detail);
      if (status === 429) limited.add(id);
    }
  }
  return seen;
};

const TYPES = ['', 'text/plain', 'application/json', 'image/png', 'application/octet-stream', 'text/html; charset=utf-8', 'application/problem+json', 'application/pdf'];
const lambdaRun = async (c: LambdaCase, t: any): Promise<string[]> => {
  const { awsLambda } = await t.lib('aws-lambda');
  const app = c.app === 'edge' ? new (await t.lib('edge')).BareEdge() : new (await t.lib()).BareJS();
  let got: any;
  const wf = (s: string) => s.toWellFormed();
  const bytes = (s: string, bin: boolean) => Buffer.from(bin ? s : wf(s), bin ? 'latin1' : 'utf8');
  const empty = [204, 205, 304].includes(c.res.status);
  const setCookies = Array.from({ length: Math.min(c.res.setCookies, 5) }, (_, i) => `c${i}=v${i}; Path=/; Expires=Wed, 09 Jun 2027 10:18:14 GMT`);
  const answer = bytes(c.res.text, c.res.bin);
  app.all('/*', async (ctx: any) => {
    const u = new URL(ctx.req.url);
    got = { method: ctx.req.method, origin: u.origin, path: u.pathname, query: [...u.searchParams], headers: ctx.req.headers, cookies: { ...ctx.cookies }, ip: ctx.ip, body: ['GET', 'HEAD'].includes(ctx.req.method) ? null : Buffer.from(await ctx.req.arrayBuffer()) };
    const h = new Headers({ 'x-r': 'one, two' });
    if (c.res.type) h.set('content-type', c.res.type);
    for (const x of setCookies) h.append('set-cookie', x);
    return new Response(empty ? null : new Uint8Array(answer), { status: c.res.status, headers: h });
  });
  const segs = c.segs.map((s) => encodeURIComponent(wf(s))).filter((s) => s && s !== '.' && s !== '..');
  const path = '/' + segs.join('/');
  const query = c.query.map(({ k, v }) => ({ k: wf(k), v: wf(v) }));
  const enc = (s: string) => encodeURIComponent(s);
  const multi: Record<string, string[]> = Object.create(null);
  const hm: Record<string, string[]> = Object.create(null);
  // API Gateway REST decodes the query. A load balancer passes it on as the client wrote it.
  const raw = c.via === 'alb' || c.via === 'albmulti';
  for (const { k, v } of query) (multi[raw ? enc(k) : k] ??= []).push(raw ? enc(v) : v);
  for (const h of c.headers) { const v = ascii(h.value); if (v) (hm[h.name.toLowerCase()] ??= []).push(v); }
  const cookies = c.jar.map((x, i) => `k${i}=${enc(wf(x))}`);
  hm.host = ['app.example'];
  hm['x-forwarded-proto'] = [c.proto];
  hm['x-forwarded-for'] = [[ascii(c.spoof), ...(raw ? [c.source] : [])].filter(Boolean).join(', ') || '1.1.1.1'];
  if (cookies.length > 0 && c.via !== 'v2') hm.cookie = [cookies.join('; ')];
  const lastOf = (m: Record<string, string[]>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, v[v.length - 1]!]));
  const hasBody = !['GET', 'HEAD'].includes(c.method);
  const sent = bytes(c.body, c.bin);
  const event: any = { body: hasBody && sent.length > 0 ? (c.bin ? sent.toString('base64') : sent.toString()) : null, isBase64Encoded: c.bin };
  if (c.via === 'v2') Object.assign(event, { version: '2.0', rawPath: path, rawQueryString: query.map(({ k, v }) => `${enc(k)}=${enc(v)}`).join('&'), headers: Object.fromEntries(Object.entries(hm).map(([k, v]) => [k, v.join(',')])), requestContext: { http: { method: c.method, path, sourceIp: c.source } }, ...(cookies.length > 0 ? { cookies } : {}) });
  else Object.assign(event, { httpMethod: c.method, path, requestContext: raw ? { elb: { targetGroupArn: 'arn' } } : { identity: { sourceIp: c.source } } });
  if (c.via === 'v1' || c.via === 'alb') Object.assign(event, { headers: lastOf(hm), queryStringParameters: query.length > 0 || raw ? lastOf(multi) : null });
  if (c.via === 'v1' || c.via === 'albmulti') Object.assign(event, { multiValueHeaders: hm, multiValueQueryStringParameters: query.length > 0 || raw ? multi : null });
  const out = await awsLambda(app)(event);
  const label = c.via === 'alb' || c.via === 'albmulti' ? 'ALB' : 'API Gateway';
  if (!got) fail(`lambda: event is refused (${label})`, { event, out });
  const diff = (what: string, want: unknown, have: unknown) => { if (JSON.stringify(want) !== JSON.stringify(have)) fail(`lambda: ${what} (${label})`, { want, have, via: c.via, event }); };
  diff('method is changed', c.method, got.method);
  diff('path is changed', new URL(path, 'http://x').pathname, got.path);
  diff('origin is not the Host of the request', `${c.proto}://app.example`, got.origin);
  // An ALB without multi-value headers keeps only the last value itself
  const group = (pairs: Array<[string, string]>) => { const m = new Map<string, string[]>(); for (const [k, v] of pairs) m.set(k, c.via === 'alb' ? [v] : [...(m.get(k) ?? []), v]); return [...m].sort((a, b) => (a[0] < b[0] ? -1 : 1)); };
  diff('query values are changed', group(query.map(({ k, v }) => [k, v])), group(got.query));
  for (const [k, vs] of Object.entries(hm)) {
    if (k === 'host' || k === 'cookie') continue;
    diff('request header is changed', (c.via === 'alb' ? vs.slice(-1) : vs).join(',').replace(/\s*,\s*/g, ','), (got.headers.get(k) ?? '').replace(/\s*,\s*/g, ','));
  }
  diff('request cookies are changed', c.jar.map((x, i) => [`k${i}`, wf(x)]).sort(), Object.entries(got.cookies).sort());
  if (hasBody) diff('request body is changed', sent.toString('latin1'), got.body.toString('latin1'));
  if (!same(got.ip, c.source)) fail(`lambda: wrong client address (${label})`, { got: got.ip, want: c.source, event });
  // What each service reads from the result
  const back: Record<string, string[]> = {};
  const put = (h?: Record<string, unknown>) => { for (const [k, v] of Object.entries(h ?? {})) back[k.toLowerCase()] = Array.isArray(v) ? v : [String(v)]; };
  if (c.via !== 'albmulti') put(out.headers);
  if (c.via === 'v1' || c.via === 'albmulti') put(out.multiValueHeaders);
  if (c.via === 'v2' && out.cookies) back['set-cookie'] = out.cookies;
  diff('status is changed', c.res.status, out.statusCode);
  diff('response bytes are changed', empty || c.method === 'HEAD' ? '' : answer.toString('latin1'), Buffer.from(out.body ?? '', out.isBase64Encoded ? 'base64' : 'utf8').toString('latin1'));
  diff('response header is lost', ['one, two'], back['x-r']);
  if (c.res.type) diff('response type is lost', [c.res.type], back['content-type']);
  // Without multi-value headers an ALB can send one header per name, so one cookie is the least
  const have = back['set-cookie'] ?? [];
  if (c.via === 'alb') { if (setCookies.length > 0 && have.length === 0) fail('lambda: Set-Cookie is lost behind an ALB without multi-value headers', { out }); }
  else diff('response cookies are changed', setCookies, have);
  return [`lambda:${c.via}:${c.res.status}:${out.isBase64Encoded}:${hasBody}:${c.res.type}:${setCookies.length > 1}`];
};

const hostRun = async (c: HostCase, t: any): Promise<string[]> => {
  const app = new (await t.lib()).BareJS();
  setTrust(app, c.trust, ['127.0.0.1']);
  if (c.use) app.use((_: any, next: any) => next());
  app.get('/h/:id', (ctx: any) => ctx.json({ url: ctx.req.url, id: ctx.params.id }));
  app.get('/go', (ctx: any) => ctx.redirect(ctx.query.u));
  const port = await t.serve(app);
  const host = ascii(c.host);
  const fhost = ascii(c.fhost);
  const send = (path: string) => exchange(port, [`GET ${path} HTTP/1.1\r\nHost: ${host}\r\n${fhost ? `X-Forwarded-Host: ${fhost}\r\n` : ''}X-Forwarded-Proto: ${ascii(c.fproto)}\r\n\r\n`], ['GET']);
  const a = (await send('/h/7?a=1')).list[0];
  if (!a) return ['host:no-answer'];
  const ordinary = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*)(?:\.[a-z][a-z0-9]*)*(?::[1-9]\d{0,3})?$/i.test(host) && !/^\d+(:|$)/.test(host);
  if (a.status !== 200) {
    if (ordinary) fail('host: an ordinary Host is refused', { host, status: a.status });
    if (a.status >= 500) fail('host: a strange Host header is a server error', { host, status: a.status, body: a.body.toString() });
    return [`host:${a.status}`];
  }
  // A proxy in front decides by the path, so the app must see the same one
  const b = (await send('/01234567/h/7')).list[0];
  if (b && b.status !== 404 && b.status !== 400) fail('host: another path is served than the one requested', { host, path: '/01234567/h/7', status: b.status, body: b.body.toString().slice(0, 200) });
  const { url, id } = JSON.parse(a.body.toString());
  let u: URL;
  try { u = new URL(url); } catch { return fail('host: ctx.req.url is not a URL', { host, url }); }
  if (u.pathname !== '/h/7' || id !== '7' || u.search !== '?a=1') fail('host: the Host header changes the path of ctx.req.url', { host, url });
  if (ordinary && u.host !== new URL(`http://${host}`).host) fail('host: ctx.req.url has another host', { host, fhost, url });
  if (u.protocol !== 'http:') fail('host: X-Forwarded-Proto changes ctx.req.url', { url, fproto: c.fproto });
  const loc = c.location.toWellFormed();
  const r = (await send(`/go?u=${encodeURIComponent(loc)}`)).list[0];
  if (!r) return fail('host: no answer to a redirect', { loc });
  if (header(r, 'x-evil') !== undefined) fail('redirect: header injected', { loc, headers: r.headers });
  const locations = r.headers.filter(([k]) => k.toLowerCase() === 'location').map(([, v]) => v);
  if (/^[\x21-\x7e]+$/.test(loc) && (r.status !== 302 || locations.length !== 1 || locations[0] !== loc)) fail('redirect: Location is changed', { loc, status: r.status, locations });
  return [`host:200:${r.status}:${c.use}`];
};

const ADDR = ['203.0.113.5', '198.51.100.7', '10.0.0.1', '10.9.1.2', '127.0.0.1', '127.0.0.9', '192.168.1.1', '2001:db8::1', '2001:db8:1::5', 'fd00::1', '::1', 'fe80::1%eth0', '::ffff:10.0.0.1', '::ffff:a00:1', '::FFFF:203.0.113.5', '0.0.0.0', '::'];
const RULES = ['10.0.0.1', '10.0.0.0/8', '127.0.0.1', '127.0.0.0/8', '127.0.0.0/29', '192.168.0.0/16', '0.0.0.0/0', '::/0', 'fd00::/8', '2001:db8::/32', '::1', '::ffff:10.0.0.0/104', '::ffff:10.0.0.1', '10.0.0.0/33', '10.0.0.0/', '10.0.0.0/08', '10.0.0.0/-1', '10.0.0.0/8/9', '010.0.0.1', '', ' 10.0.0.1 ', '2001:DB8::1', '10.0.0.0/31', '2001:db8::/129', 'localhost', '*', '203.0.113.5/32', '::ffff:0:0/96'];
const NAMES = ['x-forwarded-for', 'x-forwarded-for', 'x-forwarded-for', 'X-Forwarded-For', 'x-real-ip', 'cf-connecting-ip', 'forwarded', 'true-client-ip', 'x-client-ip'];
const written = (r: Rng): string => {
  const a = r.pick(ADDR);
  switch (r.int(0, 9)) {
    case 0: return a.includes(':') ? `[${a}]:443` : `${a}:${r.int(0, 70000)}`;
    case 1: return `[${a}]`;
    case 2: return r.pick(['unknown', '', ' ', '-', '_hidden', '1.2.3', '1.2.3.4.5', '256.1.1.1', '01.2.3.4', '1.2.3.4:', '[::1', '::1]:80', ':::', '1.2.3.4/8', 'for=1.2.3.4', '"1.2.3.4"', '0x7f.1']);
    case 3: return text(r);
    default: return a;
  }
};
const HOWS: How[] = ['string', 'ip', 'deno', 'bun', 'none', 'cf', 'pages', 'pages-cf', 'netlify', 'vercel', 'net'];
const WHERES: Where[] = ['handler', 'async', 'mw', 'routemw', 'error', 'notfound', 'derive', 'defer'];
const many = (n: number, from = 0): Array<{ addr: string }> => Array.from({ length: n }, (_, i) => ({ addr: `198.18.${(from + i) >> 8}.${(from + i) & 255}` }));

const area: Area<Case> = {
  id: 11, name: 'proxy-ip', title: 'Client address, rate limits, Host header and serverless adapters', engines: ['bun', 'http', 'uws'],
  free: ['peer', 'value', 'last', 'fake', 'segs', 'k', 'v', 'jar', 'body', 'spoof', 'text', 'host', 'fhost', 'location', 'client', 'spell', 'times'],
  seeds: [
    ...HOWS.map((how): Case => ({ kind: 'ip', app: 'bare', how, where: 'handler', trust: 'off', rules: [], reqs: ['GET', 'HEAD', 'POST'].map((method) => ({ peer: '203.0.113.5', last: 8, method, headers: [{ name: 'x-forwarded-for', value: '6.6.6.6' }], gone: false })) })),
    ...WHERES.map((where): Case => ({ kind: 'ip', app: 'bare', how: 'net', where, trust: 'list', rules: ['127.0.0.1'], reqs: [false, true].flatMap((gone) => [0, 8].map((last) => ({ peer: '', last, method: 'GET', headers: [{ name: 'X-Forwarded-For', value: '6.6.6.6' }, { name: 'X-Forwarded-For', value: '203.0.113.9:4711' }], gone }))) })),
    ...(['cf', 'pages-cf'] as const).map((how): Case => ({ kind: 'ip', app: 'edge', how, where: 'handler', trust: 'all', rules: [], reqs: [{ peer: '', last: 0, method: 'GET', headers: [{ name: 'cf-connecting-ip', value: '203.0.113.9' }, { name: 'x-forwarded-for', value: '1.1.1.1, 203.0.113.9' }], gone: false }] })),
    ...(['none', 'memory', 'redis'] as const).map((store): Case => ({ kind: 'rate', app: 'bare', net: false, hop: 'all', max: 2, maxEntries: 100, store, scope: 'use', clients: [{ addr: '9.9.9.9' }, { addr: '2001:db8::1' }], hits: [0, 1, 2, 3, 4, 5].flatMap((spell) => [0, 1].map((client) => ({ client, spell, method: 'GET', fake: '', times: 1, later: false }))) })),
    { kind: 'rate', app: 'bare', net: false, hop: 'proxy', max: 3, maxEntries: 4, store: 'none', scope: 'use', clients: many(12), hits: Array.from({ length: 12 }, (_, client) => ({ client, spell: 0, method: 'GET', fake: '', times: client === 0 ? 5 : 1, later: false })) },
    { kind: 'rate', app: 'bare', net: true, hop: 'direct', max: 2, maxEntries: 100, store: 'none', scope: 'route', clients: many(2), hits: [{ client: 0, spell: 0, method: 'HEAD', fake: '1.1.1.1', times: 3, later: false }, { client: 1, spell: 0, method: 'GET', fake: '', times: 1, later: false }, { client: 0, spell: 0, method: 'GET', fake: '', times: 3, later: true }] },
    ...(['v1', 'v2', 'alb', 'albmulti'] as const).map((via): Case => ({ kind: 'lambda', via, app: 'bare', method: 'POST', segs: ['a b', 'ລາວ'], query: [{ k: 'q', v: 'a' }, { k: 'q', v: 'b' }], headers: [{ name: 'x-a', value: '1' }, { name: 'x-a', value: '2' }], jar: ['v 1', '2'], body: '\x00\xff', bin: true, source: '203.0.113.9', spoof: '127.0.0.1', proto: 'https', res: { status: 200, type: '', text: '\xff\x00', bin: true, setCookies: 2 } })),
    { kind: 'host', trust: 'off', host: 'localhost', fhost: 'evil.test', fproto: 'https', location: '/a?b=c#d', use: false },
    { kind: 'host', trust: 'all', host: 'a.test/x?', fhost: 'evil.test', fproto: 'https', location: '/a\r\nX-Evil: 1', use: true }
  ],
  gen(r) {
    const app = r.bool(0.6) ? 'bare' as const : 'edge' as const;
    const kind = r.int(0, 9);
    if (kind <= 4) {
      const headers = () => Array.from({ length: r.int(0, 4) }, () => ({ name: r.pick(NAMES), value: Array.from({ length: r.pick([1, 1, 2, 3]) }, () => written(r)).join(r.pick([', ', ',', ' , ', ',,'])) }));
      return { kind: 'ip', app, how: r.bool(0.35) ? 'net' : r.pick(HOWS), where: r.pick(WHERES), trust: r.pick(['off', 'all', 'list', 'list', 'list'] as const), rules: Array.from({ length: r.int(1, 4) }, () => r.pick(RULES)), reqs: Array.from({ length: r.int(1, 5) }, () => ({ peer: r.bool(0.85) ? r.pick(ADDR) : written(r), last: r.pick([0, 0, 1, 7, 8, 20]), method: r.pick(['GET', 'GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS']), headers: headers(), gone: r.bool(0.1) })) };
    }
    if (kind <= 6) {
      const isNet = r.bool(0.2);
      const clients = r.bool(0.7) ? many(r.int(1, 24)) : [...many(r.int(0, 3)), { addr: '2001:db8::1' }, { addr: '2001:db8:0:1::1' }, { addr: 'fd00::1' }];
      return { kind: 'rate', app, net: isNet, hop: r.pick(['direct', 'proxy', 'all'] as const), max: r.pick([0, 1, 2, 3, 5]), maxEntries: r.pick([1, 2, 3, 8, 40, 1000]), store: r.pick(['none', 'none', 'none', 'memory', 'redis'] as const), scope: r.pick(['use', 'route'] as const), clients, hits: Array.from({ length: r.int(2, isNet ? 8 : 40) }, () => ({ client: r.int(0, clients.length - 1), spell: r.pick([0, 0, 1, 2, 3, 4, 5]), method: r.pick(['GET', 'GET', 'HEAD', 'POST']), fake: r.bool(0.3) ? written(r) : '', times: r.pick([1, 1, 2, 4, 7]), later: r.bool(0.04) })) };
    }
    if (kind <= 8) {
      return { kind: 'lambda', via: r.pick(['v1', 'v2', 'alb', 'albmulti'] as const), app, method: r.pick(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS']), segs: Array.from({ length: r.int(0, 3) }, () => text(r)), query: Array.from({ length: r.int(0, 3) }, () => ({ k: r.bool() ? r.pick(['a', 'b', '__proto__', 'a[]']) : text(r), v: r.bool() ? r.pick(['1', '', 'x y', 'a+b', '50%', 'a&b=c']) : text(r) })), headers: Array.from({ length: r.int(0, 3) }, () => ({ name: r.pick(['x-a', 'X-B', 'x-forwarded-host', 'accept']), value: text(r) })), jar: Array.from({ length: r.int(0, 2) }, () => text(r)), body: text(r, 20), bin: r.bool(), source: r.pick(['203.0.113.9', '2001:db8::1', '10.0.0.1']), spoof: r.bool() ? '' : written(r), proto: r.pick(['http', 'https']), res: { status: r.pick([200, 200, 201, 204, 304, 404, 500]), type: r.pick(TYPES), text: text(r, 20), bin: r.bool(0.3), setCookies: r.int(0, 3) } };
    }
    return { kind: 'host', trust: r.pick(['off', 'all', 'list'] as const), host: r.bool(0.7) ? r.pick(['localhost', 'a.test:8080', 'A.Test', '[::1]:80', 'a.test/x', 'a.test?x', 'a.test#x', 'u@a.test', 'a.test\\x', '', 'a..test', 'a.test:99999', '127.0.0.1', 'a.test, b.test']) : text(r), fhost: r.pick(['', 'evil.test', 'evil.test/x']), fproto: r.pick(['https', 'http', 'javascript']), location: r.pick(['/x', 'https://a.test/?a=b', '/a\r\nX-Evil: 1', '/a\nX-Evil: 1', '//x', '', 'ລາວ', text(r)]), use: r.bool() };
  },
  run: (c, t) => (c.kind === 'ip' ? ipRun(c, t) : c.kind === 'rate' ? rateRun(c, t) : c.kind === 'lambda' ? lambdaRun(c, t) : hostRun(c, t))
};
export default area;
