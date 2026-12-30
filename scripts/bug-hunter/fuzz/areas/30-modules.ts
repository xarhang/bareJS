/** The options of the modules (static files, cache, SSG, MCP, DevTools, metrics, queue, AI streams, OpenTelemetry, workflows): each one does what it says, also next to the others. */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, Violation, type Area, type Target } from '../core.ts';
import { headerSafe } from '../net.ts';
import { clockOf, openStore, type StoreKind } from '../stores.ts';

type StoreName = StoreKind | 'kv';
type Case =
  | { kind: 'files'; maxAge: number; ttlMs: number; cached: boolean; spa: boolean; spaFallback: string; fileActs: Array<{ act: 'get' | 'write' | 'wait'; file: string; size: number; ms: number; head: boolean }> }
  | { kind: 'cache'; cacheName: string; ignoreHeaders: string[]; ignoreValues: string[]; reads: string[]; asks: Array<{ team: string; user: string; other: string }> }
  | { kind: 'ssg'; origin: string; pages: string[]; dirIndex: boolean }
  | { kind: 'mcp'; include: string; maxTools: number; forwardHeaders: string[]; maxDepth: number; maxBodyBytes: number; mimeType: string; scopesSupported: string[]; resourceDocumentation: string; scopes: string[]; need: string[]; auth: boolean; depth: string; pad: number; mark: string }
  | { kind: 'devtools'; showHeaders: string[]; redactHeaders: string[]; allowReplay: boolean; heads: string[]; replay: string; allowedHosts?: string[]; host?: string }
  | { kind: 'metrics'; buckets: number[]; paths: string[]; prefix: string }
  | { kind: 'queue'; storeKey: string; otherKey: string; jobs: Array<{ id: string; works: boolean }>; retryIds: string[] }
  | { kind: 'ai'; way: 'sse' | 'data'; emits: Array<{ e: 'text' | 'data' | 'toolCall' | 'toolResult' | 'usage' | 'error'; v: any; s: string }>; ends: 'return' | 'done' | 'throw' | 'cancel' }
  | { kind: 'otel'; setResponseHeader: boolean; serviceName: string; serviceVersion: string; batchSize: number; gets: string[]; broken: boolean }
  | { kind: 'workflow'; ttlMs: number; waits: number[]; store: 'memory' | 'sqlite' }
  | { kind: 'atomic'; storeName: StoreName; same: number; ttl: number; maxKnownKeys: number }
  | { kind: 'pages'; body: string; env: string; tails: number };

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clean = (s: unknown): string => String(s).toWellFormed();
const plain = (v: any): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const token = (s: string): string => s.replace(/[^\w-]/g, '');
const ascii = (s: string): string => headerSafe(clean(s)).replace(/[^\x20-\x7e]/g, '').trim();
const ask = (app: any, path: string, init: RequestInit = {}): Promise<Response> => Promise.resolve(app.fetch(new Request(`http://localhost${path}`, init)));

const runFiles = async (c: Extract<Case, { kind: 'files' }>, t: Target): Promise<string[]> => {
  const { BareJS, staticFile } = await t.lib();
  const dir = mkdtempSync(join(tmpdir(), 'bare-fuzz-'));
  t.cleanup(() => rmSync(dir, { recursive: true, force: true }));
  const clock = clockOf(t, true);
  const [maxAge, ttlMs] = [Math.max(0, Math.floor(c.maxAge)), Math.max(1, Math.floor(c.ttlMs))];
  const now = new Map<string, string>(); const old = new Map<string, Array<{ body: string; until: number }>>();
  let time = 0; let version = 0;
  const write = (file: string, size: number) => {
    const body = `${file}:${version++}:`.padEnd(Math.min(100_000, Math.max(0, size)), 'x');
    if (now.has(file)) (old.get(file) ?? old.set(file, []).get(file)!).push({ body: now.get(file)!, until: time + ttlMs });
    now.set(file, body);
    writeFileSync(join(dir, file), body);
    // Each version has its own time, also within one millisecond
    utimesSync(join(dir, file), 1.7e9 + version * 10, 1.7e9 + version * 10);
  };
  mkdirSync(join(dir, 'sub'));
  for (const f of ['index.html', 'app.js', 'shell.html']) write(f, 40);
  const app = new BareJS();
  app.use(staticFile(dir, { maxAge, cacheMetadata: c.cached ? { ttlMs } : false, spa: c.spa, spaFallback: c.spaFallback || undefined }));
  app.get('/api', () => 'api');
  const fallback = ['index.html', 'app.js', 'shell.html'].find((f) => f === (c.spaFallback || 'index.html').replace(/^\/+|\/+$/g, ''));
  const tags: string[] = [];
  for (const a of c.fileActs) {
    if (a.act === 'wait') { const ms = Math.max(0, Math.floor(a.ms)); time += ms; clock.skip(ms); continue; }
    const file = ['index.html', 'app.js', 'shell.html'].includes(a.file) ? a.file : 'none';
    if (a.act === 'write') { if (file !== 'none') write(file, a.size); continue; }
    const r = await ask(app, a.file === 'api' ? '/api' : file === 'none' ? '/no/page' : `/${file}`, { method: a.head ? 'HEAD' : 'GET' });
    const body = await r.text();
    if (a.file === 'api') { if (r.status !== 200 || (!a.head && body !== 'api')) fail('modules: staticFile() hides a route', { status: r.status, body }); continue; }
    const real = file === 'none' ? (c.spa ? fallback : undefined) : file;
    if (real === undefined) { if (r.status !== 404) fail('modules: staticFile() answers for a file that does not exist', { status: r.status, body: body.slice(0, 80), fallback: c.spaFallback }); continue; }
    if (r.status !== 200) fail('modules: staticFile() does not find a file', { status: r.status, file, spa: c.spa, fallback: c.spaFallback });
    const length = r.headers.get('content-length');
    if (a.head) { if (body !== '') fail('modules: a HEAD reply has a body', { file }); }
    else {
      if (length !== null && Number(length) !== body.length) fail('modules: staticFile() sends another number of bytes than it says', { length, got: body.length, file });
      const recent = (old.get(real) ?? []).filter((o) => time < o.until).map((o) => o.body);
      // The start of a new file with the length of the old one would be a mix of both
      if (body !== now.get(real) && !(c.cached && recent.includes(body))) fail('modules: staticFile() sends a file that is out of date, or a mix', { file, got: body.slice(0, 30), length: body.length, want: now.get(real)!.slice(0, 30), wantLength: now.get(real)!.length, cached: c.cached });
    }
    const control = r.headers.get('cache-control');
    if (control !== (file === 'none' ? 'no-cache' : `public, max-age=${maxAge}`)) fail('modules: staticFile() sends another max-age than its option says', { control, maxAge, file });
    tags.push(`files:${c.cached}:${file === 'none'}:${a.head}`);
  }
  return tags;
};

const runCache = async (c: Extract<Case, { kind: 'cache' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { cache } = await t.lib('cache');
  const opened: string[] = []; const boxes = new Map<string, Map<string, Response>>();
  const g = globalThis as any; const before = Object.getOwnPropertyDescriptor(g, 'caches');
  Object.defineProperty(g, 'caches', { configurable: true, value: { open: async (name: string) => {
    opened.push(name);
    const box = boxes.get(name) ?? boxes.set(name, new Map()).get(name)!;
    return { match: async (q: Request) => box.get(q.url)?.clone(), put: async (q: Request, r: Response) => { box.set(q.url, new Response(await r.arrayBuffer(), { status: r.status, headers: r.headers })); } };
  } } });
  t.cleanup(() => { if (before) Object.defineProperty(g, 'caches', before); else delete g.caches; });
  const app = new BareJS();
  const [ignoreHeaders, ignoreValues] = [c.ignoreHeaders.map(token).filter(Boolean), c.ignoreValues.map(token).filter(Boolean)];
  app.use((ctx: any, next: any) => { ctx.set('who', ctx.req.headers.get('x-user') ?? ''); ctx.set('conf', 'one'); return next(); });
  app.use(cache({ cacheName: token(c.cacheName) || undefined, cacheControl: 'public, max-age=60', ignoreHeaders, ignoreValues, wait: true }));
  app.get('/x', (ctx: any) => ({ team: c.reads.includes('team') ? ctx.req.headers.get('x-team') : 0, who: c.reads.includes('who') ? ctx.get('who') : 0, conf: c.reads.includes('conf') ? ctx.get('conf') : 0 }));
  const warn = console.warn; console.warn = () => {}; t.cleanup(() => { console.warn = warn; });
  const off = (name: string) => ignoreHeaders.some((h) => h.toLowerCase() === name);
  let stored = 0;
  for (const q of c.asks) {
    const [team, user, other] = [ascii(q.team), ascii(q.user), ascii(q.other)];
    const headers: Record<string, string> = {};
    if (team) headers['x-team'] = team;
    if (user) headers['x-user'] = user;
    if (other) headers['x-secret-login'] = other;
    const body: any = await (await ask(app, '/x', { headers })).json();
    // What the app says to ignore may be mixed up, everything else may not
    if (c.reads.includes('team') && !off('x-team') && body.team !== (team || null)) fail('modules: cache() gives one caller the reply of another', { by: 'header', got: body.team, team });
    if (c.reads.includes('who') && !off('x-user') && !ignoreValues.includes('who') && body.who !== user) fail('modules: cache() gives one caller the reply of another', { by: 'value', got: body.who, user });
    const total = [...boxes.values()].reduce((n, b) => n + b.size, 0);
    const unknown = (team && !off('x-team')) || (user && !off('x-user')) || (other && !off('x-secret-login'));
    if (unknown && total > stored) fail('modules: cache() keeps a reply for a request with a header that it does not know', { headers, ignoreHeaders });
    const valueRead = ['who', 'conf'].some((v) => c.reads.includes(v) && !ignoreValues.includes(v));
    if (!unknown && !valueRead && !c.reads.includes('team') && total === 0) fail('modules: cache() keeps nothing although ignoreHeaders and ignoreValues allow it', { headers, ignoreHeaders, ignoreValues, reads: c.reads });
    stored = total;
  }
  if (opened.some((n) => n !== (token(c.cacheName) || 'barejs-default'))) fail('modules: cache() opens another cache than cacheName', { opened, cacheName: c.cacheName });
  return [`cache:${stored > 0}:${c.reads.length}:${ignoreHeaders.length}`];
};

const runSsg = async (c: Extract<Case, { kind: 'ssg' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { toSSG } = await t.lib('ssg');
  const app = new BareJS();
  const pages = [...new Set(c.pages.map((p) => `/${p.replace(/[^\w/-]/g, '')}`.replace(/\/+/g, '/').replace(/(.)\/$/, '$1')))];
  for (const p of pages) app.get(p, (ctx: any) => new Response(ctx.req.url, { headers: { 'content-type': 'text/html' } }));
  const out = new Map<string, string>();
  const origin = /^https?:\/\/[a-z.]+\/*$/.test(c.origin) ? c.origin : 'http://localhost';
  const r = await toSSG(app, { origin, dirIndex: c.dirIndex, dir: '/out', fs: { mkdir: async () => {}, writeFile: async (p: string, d: any) => { out.set(p, typeof d === 'string' ? d : new TextDecoder().decode(d)); } } });
  if (!r.success) fail('modules: toSSG() fails', String(r.error));
  for (const p of pages) {
    const file = p === '/' ? '/out/index.html' : c.dirIndex ? `/out${p}/index.html` : `/out${p}.html`;
    // `/index` and `/` have one file
    if (pages.filter((x) => (x === '/' ? '/index' : x) === (p === '/' ? '/index' : p)).length > 1) continue;
    if (out.get(file) !== `${origin.replace(/\/+$/, '')}${p}`) fail('modules: toSSG() renders a page with another origin, or not at all', { p, file, got: out.get(file), origin });
  }
  return [`ssg:${pages.length}:${c.dirIndex}`];
};

const runMcp = async (c: Extract<Case, { kind: 'mcp' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { mcp, getMcpAuth } = await t.lib('mcp');
  const app = new BareJS();
  const names = c.forwardHeaders.map(token).filter(Boolean);
  const heads = ['x-team', 'x-other', 'authorization'];
  for (const p of ['/a', '/b', '/c']) app.get(p, (ctx: any) => Object.fromEntries(heads.map((h) => [h, ctx.req.headers.get(h)])));
  let asked: any[] = [];
  const maxTools = Math.max(0, Math.floor(c.maxTools));
  const [maxDepth, maxBodyBytes] = [Math.max(1, Math.floor(c.maxDepth)), Math.max(1024, Math.floor(c.maxBodyBytes))];
  const doc = `https://docs.test/${token(c.resourceDocumentation)}`;
  const scopes = c.scopes.map(token).filter(Boolean); const need = c.need.map(token).filter(Boolean);
  const supported = c.scopesSupported.map(clean);
  app.use(mcp({
    include: (r: any) => { asked.push(r); return c.include === '' || r.path.includes(c.include); }, maxTools, maxDepth, maxBodyBytes, ...(names.length ? { forwardHeaders: names } : {}),
    resources: [{ uri: 'mem://a', name: 'a', mimeType: clean(c.mimeType) || undefined, read: () => 'text' }],
    tools: [{ name: 'who', description: 'd', inputSchema: { type: 'object' }, handler: (_: any, ctx: any) => getMcpAuth(ctx) ?? 'nobody' }],
    ...(c.auth ? { auth: { resource: 'https://api.test/mcp', authorizationServers: ['https://login.test'], scopesSupported: supported, resourceDocumentation: doc, requiredScopes: need, verifyToken: (tok: string) => (tok === 'good' ? { sub: 'bob', scopes } : null) } } : {})
  }));
  const depth = ascii(c.depth); const mark = ascii(c.mark) || 'm';
  const call = async (method: string, params: any = {}, extra: Record<string, string> = {}) => {
    const r = await ask(app, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer good', 'x-team': mark, 'x-other': mark, ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    return { status: r.status, json: await r.json() as any };
  };
  if (c.auth) {
    const meta: any = await (await ask(app, '/.well-known/oauth-protected-resource/mcp')).json();
    if (!same(meta.scopes_supported, plain(supported)) || meta.resource_documentation !== doc) fail('modules: the metadata of mcp() has other values than its options', { meta, supported, doc });
    if ((await call('tools/list', {}, { authorization: 'Bearer bad' })).status !== 401) fail('modules: mcp() accepts a wrong token', {});
  }
  const list = await call('tools/list');
  if (c.auth && need.some((n) => !scopes.includes(n))) { if (list.status !== 403) fail('modules: mcp() lets a token without the scopes in', { need, scopes, status: list.status }); return ['mcp:403']; }
  const routes = ['/a', '/b', '/c'].filter((p) => c.include === '' || p.includes(c.include)).slice(0, maxTools);
  const tools = list.json.result?.tools?.map((x: any) => x.name);
  if (!same(tools, [...routes.map((p) => `get_${p.slice(1)}`), 'who'])) fail('modules: mcp() lists other tools than include and maxTools say', { tools, routes, include: c.include, maxTools });
  if (maxTools >= 3 && asked.length < 3) fail('modules: mcp() does not ask include()', asked);
  asked = [];
  const mime = (await call('resources/list')).json.result.resources[0].mimeType;
  if ((mime ?? '') !== clean(c.mimeType)) fail('modules: mcp() gives another mimeType', { mime, mimeType: c.mimeType });
  for (const p of ['/a', '/b', '/c']) {
    const r = await call('tools/call', { name: `get_${p.slice(1)}`, arguments: {} });
    if (!routes.includes(p)) { if (!r.json.error) fail('modules: mcp() runs a tool that include or maxTools hides', { p, r }); continue; }
    const got = JSON.parse(r.json.result.content[0].text);
    const passed = names.length ? names.map((n) => n.toLowerCase()) : ['authorization'];
    const want = Object.fromEntries(heads.map((h) => [h, passed.includes(h) ? (h === 'authorization' ? 'Bearer good' : mark) : null]));
    if (!same(got, want)) fail('modules: mcp() passes other headers on than forwardHeaders says', { got, want });
  }
  const who = await call('tools/call', { name: 'who' });
  if (who.json.result.content[0].text !== (c.auth ? JSON.stringify({ sub: 'bob', scopes }) : 'nobody')) fail('modules: getMcpAuth() gives another caller', who.json);
  if (depth !== '') {
    const n = Number(depth);
    const r = await call('tools/call', { name: 'who' }, { 'x-bare-mcp-depth': depth });
    const okay = Number.isInteger(n) && n >= 0 && n < maxDepth;
    if (okay ? !r.json.result : !r.json.error) fail('modules: mcp() does not keep to maxDepth', { depth, maxDepth, r: r.json });
  }
  const pad = 'x'.repeat(Math.min(20_000, Math.max(0, Math.floor(c.pad))));
  const size = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad } }).length;
  const big = await call('ping', { pad });
  if ((big.status === 413) !== (size > maxBodyBytes)) fail('modules: mcp() does not keep to maxBodyBytes', { size, maxBodyBytes, status: big.status });
  return [`mcp:${routes.length}:${c.auth}:${names.length}`];
};

const runDevtools = async (c: Extract<Case, { kind: 'devtools' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { devtools } = await t.lib('devtools');
  const app = new BareJS();
  const [show, redact, heads] = [c.showHeaders, c.redactHeaders, c.heads].map((l) => l.map((h) => token(h).toLowerCase()).filter(Boolean)) as [string[], string[], string[]];
  app.use(devtools({ enabled: true, showHeaders: show, redactHeaders: redact, allowReplay: c.allowReplay, allowedHosts: c.allowedHosts }));
  let hits = 0;
  app.get('/x', () => { hits++; return 'ok'; });
  const known = ['accept-language', 'user-agent']; const logins = ['authorization', 'cookie', 'x-api-key'];
  const headers = new Headers();
  for (const h of [...known, ...logins, 'x-sso-user', ...heads]) headers.set(h, 'V4LUE');
  await (await ask(app, '/x', { headers })).text();
  const state: any = await (await ask(app, '/__bare/api/state')).json();
  const entry = state.requests[0];
  if (state.requests.length !== 1 || entry.path !== '/x' || entry.status !== 200) fail('modules: devtools() lists other requests', state.requests);
  for (const h of headers.keys()) {
    const visible = entry.reqHeaders[h] === 'V4LUE';
    if (visible && (redact.includes(h) || logins.includes(h) || (h === 'x-sso-user' && !show.includes(h)))) fail('modules: devtools() shows a header that may be a login', { h, show, redact });
    if (!visible && !redact.includes(h) && !logins.includes(h) && (show.includes(h) || known.includes(h))) fail('modules: devtools() hides a header that it should show', { h, show, redact });
  }
  const path = clean(c.replay);
  hits = 0;
  const r = await ask(app, '/__bare/api/replay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method: 'GET', path }) });
  const page = await (await ask(app, '/__bare')).text();
  if (!page.includes(`ALLOW_REPLAY = ${c.allowReplay}`)) fail('modules: the page of devtools() has another allowReplay', { allowReplay: c.allowReplay });
  if (!c.allowReplay && (r.status !== 404 || hits > 0)) fail('modules: devtools() replays although allowReplay is false', { status: r.status, hits });
  if (c.allowReplay && path === '/x' && (hits !== 1 || r.status !== 200)) fail('modules: devtools() does not replay', { status: r.status, hits });
  if ((await ask(app, '/__bare/api/replay', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.test' }, body: '{"path":"/x"}' })).ok) fail('modules: another site can replay', {});
  // Only names on the list, addresses and localhost may open it: another name may be a website that points it at this machine
  const host = c.host ?? 'localhost'; const allowed = c.allowedHosts ?? [];
  const opens = /^(?:localhost|app\.localhost|127\.0\.0\.1|\[::1\]|10\.0\.0\.5)$/.test(host) || allowed.some((a) => a === '*' || a.toLowerCase() === host || (a.startsWith('.') && `.${host}`.endsWith(a)));
  for (const [path, method] of [['', 'GET'], ['/api/state', 'GET'], ['/stream', 'GET'], ['/api/clear', 'POST'], ...(c.allowReplay ? [['/api/replay', 'POST']] : [])] as string[][]) {
    const res = await ask(app, `/__bare${path}`, { method, headers: { host: `${host}:3000`, origin: `http://${host}:3000`, 'content-type': 'application/json' }, body: method === 'POST' ? '{"path":"/x"}' : undefined });
    await res.body?.cancel();
    if ((res.status === 200) !== opens) fail(`modules: devtools() ${opens ? 'refuses a host that may open it' : 'answers a host that is not allowed'}`, { path, host, allowed, status: res.status });
  }
  return [`devtools:${c.allowReplay}:${show.length}:${redact.length}:${opens}`];
};

const runMetrics = async (c: Extract<Case, { kind: 'metrics' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { metrics } = await t.lib('metrics');
  const buckets = [...new Set(c.buckets.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  const prefix = c.prefix.replace(/\W/g, '').replace(/^\d+/, '');
  const app = new BareJS();
  app.use(metrics({ buckets, prefix }));
  app.get('/fast', () => 'ok'); app.get('/slow', () => sleep(6).then(() => 'ok'));
  const paths = c.paths.filter((p) => p === '/fast' || p === '/slow').slice(0, 12);
  await Promise.all(paths.map(async (p) => (await ask(app, p)).text()));
  const raw = await (await ask(app, '/metrics')).text();
  for (const p of new Set(paths)) {
    const lines = raw.split('\n').filter((l) => l.startsWith(`${prefix}http_request_duration_seconds_bucket{`) && l.includes(`path="${p}"`));
    const row = lines.map((l) => { const m = /le="([^"]+)"\} (\d+)$/.exec(l); return m ? [Number(m[1] === '+Inf' ? Infinity : m[1]), Number(m[2])] as const : fail('modules: metrics() writes a line that Prometheus cannot read', l); });
    const want = [...buckets.sort((a, b) => a - b), Infinity];
    if (!same(row.map(([le]) => String(le)), want.map(String))) fail('modules: metrics() has other buckets than its option', { got: row, want: want.map(String) });
    const count = paths.filter((x) => x === p).length;
    if (row.at(-1)![1] !== count || row.some(([, n], i) => i > 0 && n < row[i - 1]![1])) fail('modules: the buckets of metrics() do not add up', { row, count });
    if (p === '/slow' && row.some(([le, n]) => le < 0.003 && n > 0)) fail('modules: metrics() puts a slow request in a fast bucket', { row });
  }
  return [`metrics:${buckets.length}:${paths.length}`];
};

const runQueue = async (c: Extract<Case, { kind: 'queue' }>, t: Target): Promise<string[]> => {
  const { createQueue } = await t.lib('queue');
  const store = (await openStore(t, 'memory'))();
  const [storeKey, otherKey] = [clean(c.storeKey) || undefined, clean(c.otherKey) || undefined];
  const make = (key: string | undefined) => { const q = createQueue({ store, storeKey: key, retries: 0, backoffMs: 1 }); t.cleanup(() => q.stop()); return q; };
  const jobs = [...new Map(c.jobs.map((j) => [clean(j.id) || 'j', j])).entries()].slice(0, 12);
  const ran: string[] = []; let broken = true;
  const q = make(storeKey);
  q.process('job', (_: any, job: any) => { ran.push(job.id); if (broken && !jobs.find(([id]) => id === job.id)?.[1].works) throw new Error('no'); });
  for (const [id] of jobs) q.enqueue('job', { id }, { id });
  await q.drain(3000);
  const dead = jobs.filter(([, j]) => !j.works).map(([id]) => id);
  const listed = () => q.deadLetter().map((d: any) => d.id).sort();
  if (!same(listed(), [...dead].sort())) fail('modules: the queue has other dead letters', { got: listed(), dead });
  await q.stop();
  // Another process with the same key finds them, one with another key does not
  const other = make(otherKey === storeKey ? `${otherKey ?? 'bare:queue'}-b` : otherKey);
  await other.restore({ claimLockMs: 0 });
  if (other.deadLetter().length > 0) fail('modules: a queue finds the jobs of another storeKey', { storeKey, otherKey, got: other.deadLetter().length });
  const next = make(storeKey);
  ran.length = 0; broken = false;
  next.process('job', (_: any, job: any) => { ran.push(job.id); });
  await next.restore({ claimLockMs: 0 });
  if (!same(next.deadLetter().map((d: any) => d.id).sort(), [...dead].sort())) fail('modules: a restart loses dead letters', { got: next.deadLetter().map((d: any) => d.id), dead, storeKey });
  const left = new Set(dead);
  for (const raw of c.retryIds.slice(0, 5)) {
    const id = raw === '*' ? undefined : clean(raw);
    const n = next.retryDeadLetter(id);
    const expected = id === undefined ? left.size : left.has(id) ? 1 : 0;
    if (n !== expected) fail('modules: retryDeadLetter() takes another number of jobs', { id, n, expected });
    if (id === undefined) left.clear(); else left.delete(id);
  }
  await next.drain(3000);
  if (!same([...ran].sort(), dead.filter((d) => !left.has(d)).sort())) fail('modules: retryDeadLetter() runs other jobs', { ran, left: [...left], dead });
  if (!same(next.deadLetter().map((d: any) => d.id).sort(), [...left].sort())) fail('modules: retryDeadLetter() leaves other dead letters', { got: next.deadLetter().length, left: [...left] });
  return [`queue:${dead.length}:${left.size}`];
};

const runAi = async (c: Extract<Case, { kind: 'ai' }>, t: Target): Promise<string[]> => {
  const { aiStream, aiDataStream } = await t.lib('ai');
  let signal: AbortSignal | undefined;
  const emits = c.emits.slice(0, 20);
  const sent: Array<[string, any]> = [];
  const res: Response = (c.way === 'sse' ? aiStream : aiDataStream)(async (emit: any) => {
    signal = emit.signal;
    for (const x of emits) {
      const s = clean(x.s); const v = plain(x.v) ?? null;
      if (c.way === 'sse') {
        if (x.e === 'text') { emit.text(s); sent.push(['text', { delta: s }]); }
        else if (x.e === 'data') continue;
        else if (x.e === 'toolCall') { emit.toolCall({ id: s, name: 'n', arguments: v }); sent.push(['tool_call', { id: s, name: 'n', arguments: v }]); }
        else if (x.e === 'toolResult') { emit.toolResult({ id: s, result: v }); sent.push(['tool_result', { id: s, result: v }]); }
        else if (x.e === 'usage') { emit.usage({ promptTokens: 1, completionTokens: 2 }); sent.push(['usage', { promptTokens: 1, completionTokens: 2 }]); }
        else { emit.error(s, 'code'); sent.push(['error', { message: s, code: 'code' }]); }
      } else {
        if (x.e === 'text') { emit.text(s); sent.push(['0', s]); }
        else if (x.e === 'data') { emit.data(v); sent.push(['2', [v]]); }
        else if (x.e === 'toolCall') { emit.toolCall({ toolCallId: s, toolName: 'n', args: v }); sent.push(['9', { toolCallId: s, toolName: 'n', args: v }]); }
        else if (x.e === 'toolResult') { emit.toolResult({ toolCallId: s, result: v }); sent.push(['a', { toolCallId: s, result: v }]); }
        else if (x.e === 'usage') continue;
        else { emit.error(s); sent.push(['3', s]); }
      }
      if (x.s.length % 3 === 0) await sleep(0);
    }
    if (c.ends === 'cancel') { await sleep(20); return; }
    if (c.ends === 'throw') throw new Error('boom');
    if (c.ends === 'done') {
      if (c.way === 'sse') emit.done(); else emit.finish({ finishReason: 'length', usage: { promptTokens: 1 } });
      emit.text('after the end');
    }
  });
  if (c.ends === 'cancel') {
    const reader = res.body!.getReader();
    if (sent.length > 0) await reader.read();
    await reader.cancel();
    await sleep(1);
    if (!signal?.aborted) fail('modules: the signal of an AI stream does not fire when the client leaves', { way: c.way });
    await sleep(25);
    return ['ai:cancel'];
  }
  const raw = await res.text();
  const got: Array<[string, any]> = c.way === 'sse'
    ? raw.split('\n\n').filter(Boolean).map((f) => { const m = /^event: (\w+)\ndata: (.*)$/.exec(f) ?? fail('modules: an AI stream has a broken frame', { f, raw: raw.slice(0, 400) }); return [m[1]!, JSON.parse(m[2]!)]; })
    : raw.split('\n').filter(Boolean).map((l) => { const m = /^(\w):(.*)$/.exec(l) ?? fail('modules: an AI stream has a broken frame', { l }); return [m[1]!, JSON.parse(m[2]!)]; });
  const end: [string, any] = c.way === 'sse' ? (c.ends === 'throw' ? ['error', { message: 'boom' }] : ['done', { ok: true }])
    : c.ends === 'throw' ? ['3', 'boom'] : ['d', c.ends === 'done' ? { finishReason: 'length', usage: { promptTokens: 1 } } : { finishReason: 'stop' }];
  if (!same(got, plain([...sent, end]))) fail('modules: an AI stream sends other events than the app gave', { got, want: [...sent, end] });
  if (signal?.aborted) fail('modules: the signal of an AI stream fires without reason', { ends: c.ends });
  return [`ai:${c.way}:${c.ends}:${emits.length}`];
};

const runOtel = async (c: Extract<Case, { kind: 'otel' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { otel, createOtlpExporter } = await t.lib('otel');
  const got: any[] = []; const errors: any[] = [];
  const fetchImpl = async (_: string, init: any) => { got.push(JSON.parse(init.body)); return new Response(null, { status: c.broken ? 500 : 200 }); };
  const options = { url: 'http://otel.test', serviceName: clean(c.serviceName) || undefined, serviceVersion: clean(c.serviceVersion) || undefined, batchSize: Math.max(1, Math.floor(c.batchSize)), flushIntervalMs: 0, fetchImpl, onError: (e: any) => errors.push(e) };
  const mw = otel({ ...options, setResponseHeader: c.setResponseHeader });
  const app = new BareJS();
  app.use(mw); app.get('/*', () => 'ok');
  const paths = c.gets.slice(0, 10).map((p) => `/${encodeURIComponent(clean(p))}`).filter((p) => !/^\/\.{1,2}$/.test(p));
  const parents: string[] = [];
  for (const p of paths) { const r = await ask(app, p); const tp = r.headers.get('traceparent'); if ((tp !== null) !== c.setResponseHeader) fail('modules: otel() does not keep to setResponseHeader', { tp, setResponseHeader: c.setResponseHeader }); if (tp) parents.push(tp); }
  const okay = await mw.flush();
  const waiting = mw.exporter.buffered;
  if (waiting !== 0) fail('modules: flush() of otel() leaves spans', { waiting });
  await mw.stop();
  const direct = createOtlpExporter(options);
  direct.record({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), method: 'GET', path: '/direct', status: 200, durationMs: 1 });
  const flushed = await direct.flush();
  await direct.stop();
  if (flushed !== !c.broken || (!okay && !c.broken)) fail('modules: flush() says something else than the collector', { flushed, okay, broken: c.broken });
  if (c.broken !== errors.length > 0) fail('modules: otel() does not report a failed export', { errors: errors.length, broken: c.broken });
  const spans = got.flatMap((p) => p.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans)));
  if (!same(spans.map((s: any) => s.name).sort(), [...paths.map((p) => `GET ${p}`), 'GET /direct'].sort())) fail('modules: otel() exports other spans', { got: spans.map((s: any) => s.name), paths });
  for (const tp of parents) if (!spans.some((s: any) => tp.includes(s.traceId) && tp.includes(s.spanId))) fail('modules: the header of otel() names another span', { tp });
  for (const s of spans) if (BigInt(s.endTimeUnixNano) < BigInt(s.startTimeUnixNano) || !/^[0-9a-f]{32}$/.test(s.traceId)) fail('modules: otel() exports a wrong span', s);
  for (const p of got) {
    const attrs = Object.fromEntries(p.resourceSpans[0].resource.attributes.map((a: any) => [a.key, a.value.stringValue]));
    if (attrs['service.name'] !== (options.serviceName ?? 'barejs-service') || attrs['service.version'] !== options.serviceVersion) fail('modules: otel() has another service name or version', { attrs, options });
  }
  return [`otel:${c.setResponseHeader}:${c.broken}:${paths.length}`];
};

const runWorkflow = async (c: Extract<Case, { kind: 'workflow' }>, t: Target): Promise<string[]> => {
  const { defineWorkflow } = await t.lib('workflow');
  const clock = clockOf(t, true);
  const store = (await openStore(t, c.store))();
  const ttlMs = Math.max(1000, Math.floor(c.ttlMs));
  let ran = 0;
  const wf = defineWorkflow('w', async (_: any, step: any) => step.run('one', () => ++ran), { store, ttlMs, lockTtlMs: 0 });
  let saved = 0; let now = 0; let runs = 0;
  for (const ms of [0, ...c.waits.slice(0, 6)]) {
    const wait = Math.max(0, Math.floor(ms)); clock.skip(wait); now += wait;
    const known = runs > 0 && now - saved < ttlMs;
    const s = await wf.start({}, { runId: 'r' });
    if (!known) { runs++; saved = now; }
    if (ran !== runs) fail(ran > runs ? 'modules: a workflow forgets a run before ttlMs' : 'modules: a workflow keeps a run longer than ttlMs', { ran, runs, now, saved, ttlMs });
    if (s.status !== 'completed') fail('modules: a workflow does not end', s);
    // Reading it again may save it again
    if (known) return [`workflow:known:${c.store}`];
  }
  return [`workflow:${runs}:${c.store}`];
};

const runAtomic = async (c: Extract<Case, { kind: 'atomic' }>, t: Target): Promise<string[]> => {
  const S = await t.lib('store');
  const { BareJS } = await t.lib();
  let store: any;
  if (c.storeName === 'kv') {
    const data = new Map<string, string>();
    store = S.kvStore({ get: async (k: string) => { await sleep(0); return data.get(k) ?? null; }, put: async (k: string, v: string) => { await sleep(0); data.set(k, v); }, delete: async (k: string) => { data.delete(k); } });
  } else if (c.storeName === 'memory') store = S.memoryStore({ maxKnownKeys: Math.max(1, Math.floor(c.maxKnownKeys)), perWorker: c.same % 2 === 0 });
  else store = (await openStore(t, c.storeName))();
  const n = Math.min(30, Math.max(2, Math.floor(c.same)));
  const counts = (await Promise.all(Array.from({ length: n }, () => store.incr('k', 60_000)))).map((x: any) => x.count).sort((a: number, b: number) => a - b);
  const right = same(counts, Array.from({ length: n }, (_, i) => i + 1));
  if (store.atomic !== false && !right) fail('modules: a store that says it is atomic counts wrong', { store: c.storeName, counts });
  if (c.storeName === 'kv' && store.atomic !== false) fail('modules: kvStore() does not say that it is not atomic', { atomic: store.atomic });
  const app = new BareJS(); t.cleanup(() => app.stop?.());
  let error: any;
  try { app.cron('tick', 60_000, () => {}, { store, perWorker: c.same % 3 === 0 }); } catch (e) { error = e; }
  if ((error !== undefined) !== (store.atomic === false)) fail('modules: cron() takes a store without atomic writes, or refuses a good one', { store: c.storeName, error: String(error) });
  if (c.storeName === 'memory') {
    // Keys that clients choose: a full list refuses new ones, and never forgets one that still runs
    const idem = S.toIdempotencyStore(store); const max = Math.max(1, Math.floor(c.maxKnownKeys));
    if (typeof idem.lock === 'function') {
      const first = await idem.lock('first', 60_000);
      for (let i = 0; i < Math.min(max + 2, 40); i++) await idem.lock(`k${i}`, 60_000).catch(() => {});
      const again = await idem.lock('first', 60_000).catch(() => undefined);
      if (first && again === true) fail('modules: a memoryStore() that is full forgets a key in use', { max });
    }
  }
  return [`atomic:${c.storeName}:${right}`];
};

const runPages = async (c: Extract<Case, { kind: 'pages' }>, t: Target): Promise<string[]> => {
  const { cloudflarePages } = await t.lib('cloudflare-pages');
  const { BareEdge } = await t.lib('edge');
  const app = new BareEdge();
  const waits = Math.min(5, Math.max(0, Math.floor(c.tails)));
  app.post('/x', async (ctx: any) => {
    for (let i = 0; i < waits; i++) ctx.executionCtx.waitUntil(Promise.resolve(i));
    return { body: await ctx.req.text(), env: ctx.env.NAME };
  });
  const waited: Array<Promise<any>> = [];
  const [body, env] = [clean(c.body), clean(c.env)];
  const r: Response = await cloudflarePages(app)({ request: new Request('http://localhost/x', { method: 'POST', body: Buffer.from(body) }), env: { NAME: env }, params: {}, data: {}, next: async () => new Response('next'), waitUntil: (p: Promise<any>) => { waited.push(p); } });
  const got: any = await r.json();
  if (got.body !== await new Request('http://localhost/x', { method: 'POST', body: Buffer.from(body) }).text() || got.env !== env) fail('modules: cloudflarePages() gives the app another body or env', { got, body, env });
  if (!same(await Promise.all(waited), Array.from({ length: waits }, (_, i) => i))) fail('modules: cloudflarePages() loses waitUntil()', { waited: waited.length, waits });
  return [`pages:${waits}`];
};

const RUN: Record<Case['kind'], (c: any, t: Target) => Promise<string[]>> = { files: runFiles, cache: runCache, ssg: runSsg, mcp: runMcp, devtools: runDevtools, metrics: runMetrics, queue: runQueue, ai: runAi, otel: runOtel, workflow: runWorkflow, atomic: runAtomic, pages: runPages };
const listOf = <T>(r: Rng, min: number, max: number, make: () => T): T[] => Array.from({ length: r.int(min, max) }, make);
const VALUES = [null, 1, 'x', 'ລາວ\n\ndata: x', [1, { a: '\n' }], { '\n': 1 }];
const gens: Record<Case['kind'], (r: Rng) => Case> = {
  files: (r) => ({ kind: 'files', maxAge: r.pick([0, 60, 3600]), ttlMs: r.pick([1, 1000, 30_000]), cached: r.bool(0.7), spa: r.bool(), spaFallback: r.pick(['', '', 'shell.html', '/shell.html', '../x', 'none.html']), fileActs: listOf(r, 2, 10, () => ({ act: r.pick(['get', 'get', 'get', 'write', 'wait'] as const), file: r.pick(['index.html', 'app.js', 'shell.html', 'none', 'api']), size: r.pick([0, 20, 40, 41, 5000, 70_000]), ms: r.pick([1, 999, 1000, 30_000]), head: r.bool(0.2) })) }),
  cache: (r) => ({ kind: 'cache', cacheName: r.pick(['', 'v1']), ignoreHeaders: listOf(r, 0, 2, () => r.pick(['X-Team', 'x-user', 'x-secret-login'])), ignoreValues: listOf(r, 0, 2, () => r.pick(['who', 'conf'])), reads: listOf(r, 0, 2, () => r.pick(['team', 'who', 'conf'])), asks: listOf(r, 1, 5, () => ({ team: r.pick(['', '', 'a', 'b']), user: r.pick(['', '', 'bob', 'eve']), other: r.pick(['', '', '', 's']) })) }),
  ssg: (r) => ({ kind: 'ssg', origin: r.pick(['http://localhost', 'https://x.test', 'https://x.test/', 'https://x.test//']), pages: listOf(r, 1, 4, () => r.pick(['', 'about', 'a/b', 'a', 'index'])), dirIndex: r.bool() }),
  mcp: (r) => ({ kind: 'mcp', include: r.pick(['', '', 'a', 'z']), maxTools: r.pick([0, 1, 2, 3, 100]), forwardHeaders: listOf(r, 0, 2, () => r.pick(['X-Team', 'authorization', 'x-none'])), maxDepth: r.pick([1, 2, 5]), maxBodyBytes: r.pick([1024, 1100, 1e6]), mimeType: r.pick(['', 'text/plain', 'ລາວ']), scopesSupported: listOf(r, 0, 2, () => r.pick(['read', 'write', '"'])), resourceDocumentation: r.pick(['', 'guide']), scopes: listOf(r, 0, 2, () => r.pick(['read', 'write'])), need: listOf(r, 0, 2, () => r.pick(['read', 'write'])), auth: r.bool(), depth: r.pick(['', '0', '1', '4', '5', '-1', '1.5', 'x', '1e0']), pad: r.pick([0, 0, 940, 950, 1020, 5000]), mark: r.pick(['m', 'a, b', text(r)]) }),
  devtools: (r) => { const l = () => listOf(r, 0, 2, () => r.pick(['X-Sso-User', 'x-mine', 'authorization', 'user-agent', 'accept-language'])); return { kind: 'devtools', showHeaders: l(), redactHeaders: l(), allowReplay: r.bool(), heads: listOf(r, 0, 2, () => r.pick(['x-mine', 'x-new'])), replay: r.pick(['/x', '/x', '//evil.test', '/__bare/api/clear', text(r)]), allowedHosts: listOf(r, 0, 2, () => r.pick(['myapp.local', 'MyApp.local', '.example.dev', '*'])), host: r.pick(['localhost', 'app.localhost', '127.0.0.1', '[::1]', '10.0.0.5', 'myapp.local', 'a.myapp.local', 'example.dev', 'a.example.dev', 'evilexample.dev', 'evil.test', 'localhost.evil.test', '127.0.0.1.evil.test']) }; },
  metrics: (r) => ({ kind: 'metrics', buckets: listOf(r, 0, 5, () => r.pick([0.001, 0.002, 0.5, 1, 10, 1e-7, 1e21, 0.1])), paths: listOf(r, 1, 6, () => r.pick(['/fast', '/fast', '/slow'])), prefix: r.pick(['', 'app_', 'barejs_']) }),
  queue: (r) => ({ kind: 'queue', storeKey: r.pick(['', 'a', 'a:b', '*']), otherKey: r.pick(['', 'a', 'b', 'a:']), jobs: listOf(r, 1, 6, () => ({ id: r.pick(['1', '2', '3', 'x', 'ລາວ']), works: r.bool(0.4) })), retryIds: listOf(r, 0, 3, () => r.pick(['*', '1', '2', '3', 'none'])) }),
  ai: (r) => ({ kind: 'ai', way: r.pick(['sse', 'data'] as const), emits: listOf(r, 0, 6, () => ({ e: r.pick(['text', 'data', 'toolCall', 'toolResult', 'usage', 'error'] as const), v: r.pick(VALUES), s: r.bool() ? text(r) : r.pick(['id', '\n\nevent: done']) })), ends: r.pick(['return', 'return', 'done', 'throw', 'cancel'] as const) }),
  otel: (r) => ({ kind: 'otel', setResponseHeader: r.bool(), serviceName: r.pick(['', 'shop', 'ລາວ']), serviceVersion: r.pick(['', '1.0']), batchSize: r.pick([1, 2, 100]), gets: listOf(r, 0, 5, () => text(r)), broken: r.bool(0.3) }),
  workflow: (r) => ({ kind: 'workflow', ttlMs: r.pick([1000, 60_000]), waits: listOf(r, 1, 4, () => r.pick([0, 999, 1000, 59_999, 60_000, 100_000])), store: r.pick(['memory', 'sqlite'] as const) }),
  atomic: (r) => ({ kind: 'atomic', storeName: r.pick(['memory', 'sqlite', 'd1', 'upstash', 'kv'] as const), same: r.int(2, 20), ttl: 1000, maxKnownKeys: r.pick([1, 3, 1000]) }),
  pages: (r) => ({ kind: 'pages', body: text(r), env: r.pick(['', 'prod', 'ລາວ']), tails: r.int(0, 3) })
};
const KINDS = Object.keys(gens) as Array<Case['kind']>;
/** Always the same choices, so that seeds stay the same. */
const steady = (n: number): Rng => { let s = n * 7919 + 1; const next = () => { s = (s * 48271) % 2147483647; return s / 2147483647; }; const r: any = { int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)), bool: (p = 0.5) => next() < p, pick: (l: any[]) => l[Math.floor(next() * l.length)], string: (k: number) => 'abcdefgh'.slice(0, k) }; return r; };

const area: Area<Case> = {
  id: 30, name: 'modules', title: 'Options of the modules: files, cache, MCP, metrics, queue, AI, OpenTelemetry', engines: ['bun', 'http'], timeoutMs: 15_000,
  free: ['maxAge', 'ttlMs', 'size', 'ms', 'spaFallback', 'team', 'user', 'other', 'pages', 'maxTools', 'maxDepth', 'maxBodyBytes', 'mimeType', 'scopesSupported', 'resourceDocumentation', 'depth', 'pad', 'mark', 'heads', 'replay', 'buckets', 'storeKey', 'otherKey', 'id', 'retryIds', 'v', 's', 'serviceName', 'serviceVersion', 'batchSize', 'gets', 'waits', 'tails', 'same', 'maxKnownKeys', 'body', 'env', 'include'],
  seeds: KINDS.flatMap((kind, i) => [0, 1, 2, 3].map((n) => gens[kind](steady(i * 31 + n + 1)))),
  gen: (r: Rng): Case => gens[r.pick(KINDS)](r),
  async run(c, t) {
    try { return await RUN[c.kind](c, t); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail(`modules: a call fails (${c.kind})`, `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
