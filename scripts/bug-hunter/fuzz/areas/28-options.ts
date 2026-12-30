/** The options of the built-in middleware and of `ctx`, on `BareJS` and `BareEdge`: each one does what it says, whatever the request and the handler do. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, Violation, type Area, type Target } from '../core.ts';
import { headerSafe, oneLine } from '../net.ts';
import { clockOf } from '../stores.ts';

type Side = 'main' | 'edge';
type Ends = 'json' | 'response' | 'shared' | 'null' | 'throw' | 'missing' | 'own';
type Pol = string | false | null;
interface IdemReq { key: string; body: string; extra: string; wait: number; get: boolean }
type Case =
  | { kind: 'secure'; side: Side; ends: Ends; frameOptions: Pol; hsts: Pol; referrerPolicy: Pol; noSniff: boolean; permissionsPolicy: Pol; crossOriginOpenerPolicy: Pol; crossOriginResourcePolicy: Pol; csp: Pol }
  | { kind: 'cors'; side: Side; ends: Ends; verbs: string[]; allow: string[]; expose: string[]; asList: boolean; dynamic: boolean; age: number; creds: boolean; corsMethod: string }
  | { kind: 'csrf'; side: Side; ignore: string[]; cookie: string; head: string; need: boolean; csrfReqs: Array<{ method: string; cookieTok: string; headTok: string; name: 'right' | 'default' }> }
  | { kind: 'trace'; side: Side; serverTiming: string | false; exposeTraceparent: boolean; requestId: boolean; skipAt: string; format: 'json' | 'pretty'; ends: Ends; traced: Array<{ path: string; parent: string; rid: string }> }
  | { kind: 'etag'; side: Side | 'etag'; weak: boolean; keep: string[]; maxSize: number; size: number; tagEnds: 'json' | 'response' | 'shared' | 'own'; ask: 'same' | 'other' | 'list' | 'star' | 'none'; tagMethod: 'GET' | 'HEAD' }
  | { kind: 'idem'; side: Side; headerName: string; ignoreHeaders: string[]; maxKnownKeys: number; maxSize: number; maxBytes: number; ttlMs: number; retries: IdemReq[] }
  | { kind: 'jwks'; side: Side; keepMs: number; acts: Array<{ act: 'ask' | 'rotate' | 'wait' | 'down'; key: number; ms: number }> }
  | { kind: 'limit'; side: Side; max: number; perWorker: boolean; hits: Array<{ who: number; ms: number }> }
  | { kind: 'ctx'; side: Side; name: string; val: string; path: string; domain: string; secure: boolean; sameSite: 'Strict' | 'Lax' | 'None' | ''; instance: string | null; body: string; type: string }
  | { kind: 'upload'; way: 'upload' | 'stream'; allowed: string[]; maxFields: number; parts: Array<{ name: string; file: boolean; mime: string; size: number }>; chunk: number }
  | { kind: 'edge'; what: 'signal' | 'late' | 'off' | 'env'; head: string; vals: string[]; body: string }
  | { kind: 'html'; from: 'html' | 'main' | 'edge' | 'jsx' | 'stream' | 'jsxraw'; val: string; status: number; head: string; type: string };

const clean = (s: unknown): string => String(s).toWellFormed();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const byteSafe = (s: string): string => headerSafe(clean(s)).replace(/[^\x20-\x7e]/g, '').trim();
const names = (s: string | null): string[] => (s ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).sort();
/** An app may send an empty reply again and again; one with a body it may not. */
const SHARED = new Response(null, { status: 201 });
const appOf = async (t: Target, side: Side) => { const M = await t.lib(side === 'edge' ? 'edge' : undefined); return { M, app: side === 'edge' ? new M.BareEdge() : new M.BareJS() }; };
/** Handlers with every kind of result. `own` sets the headers that the middleware wants to set too. */
const answer = (ends: string, own: Record<string, string> = {}) => (ctx: any): any => {
  if (ends === 'json') return { a: 1 };
  if (ends === 'shared') return SHARED;
  if (ends === 'null') return new Response(null, { status: 204 });
  if (ends === 'throw') throw Object.assign(new Error('teapot'), { status: 418 });
  if (ends === 'own') return new Response('own', { headers: own });
  return new Response('hi', { status: 200 });
};
const statusOf = (ends: string): number => ({ json: 200, response: 200, own: 200, shared: 201, null: 204, throw: 418, missing: 404 })[ends as Ends];
/** The text with a BOM at its start, which `text()` leaves out, but not on Deno. */
const exact = async (r: Response): Promise<string> => new TextDecoder('utf-8', { ignoreBOM: true }).decode(await r.arrayBuffer());
const ask = (app: any, path = '/x', init: RequestInit = {}): Promise<Response> => Promise.resolve(app.fetch(new Request(`http://localhost${path}`, init)));

const runSecure = async (c: Extract<Case, { kind: 'secure' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const pick = (v: Pol) => (v === null ? undefined : v === false ? false : byteSafe(v) || undefined);
  const o: any = { frameOptions: pick(c.frameOptions), hsts: pick(c.hsts), referrerPolicy: pick(c.referrerPolicy), noSniff: c.noSniff, permissionsPolicy: pick(c.permissionsPolicy), crossOriginOpenerPolicy: pick(c.crossOriginOpenerPolicy), crossOriginResourcePolicy: pick(c.crossOriginResourcePolicy), contentSecurityPolicy: pick(c.csp) };
  const want: Record<string, string | null> = {
    'x-content-type-options': c.noSniff ? 'nosniff' : null, 'x-frame-options': o.frameOptions === false ? null : o.frameOptions ?? 'DENY', 'strict-transport-security': o.hsts === false ? null : o.hsts ?? 'max-age=31536000; includeSubDomains',
    'referrer-policy': o.referrerPolicy === false ? null : o.referrerPolicy ?? 'strict-origin-when-cross-origin', 'permissions-policy': o.permissionsPolicy === false ? null : o.permissionsPolicy ?? 'geolocation=(), microphone=(), camera=()',
    'cross-origin-opener-policy': o.crossOriginOpenerPolicy === false ? null : o.crossOriginOpenerPolicy ?? 'same-origin-allow-popups', 'cross-origin-resource-policy': o.crossOriginResourcePolicy || null, 'content-security-policy': o.contentSecurityPolicy || null
  };
  const own = { 'x-frame-options': 'OWN', 'referrer-policy': 'OWN' };
  app.use(M.securityHeaders(o));
  app.get('/x', answer(c.ends, own));
  // Twice: a header must not pile up on a Response that the app uses again
  for (let i = 0; i < 2; i++) {
    const r = await ask(app, c.ends === 'missing' ? '/none' : '/x');
    if (r.status !== statusOf(c.ends)) fail('options: securityHeaders() changes the status', { got: r.status, ends: c.ends });
    for (const [k, v] of Object.entries(want)) {
      const expected = c.ends === 'own' && k in own ? 'OWN' : v;
      if (r.headers.get(k) !== expected) fail(`options: securityHeaders() sends another ${k} than its option says`, { got: r.headers.get(k), expected, ends: c.ends, side: c.side });
    }
    await r.body?.cancel().catch(() => {});
  }
  return [`secure:${c.side}:${c.ends}`];
};

const runCors = async (c: Extract<Case, { kind: 'cors' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const token = (s: string) => s.replace(/[^\w-]/g, '');
  const [verbs, allow, expose] = [c.verbs, c.allow, c.expose].map((l) => l.map(token).filter(Boolean)) as [string[], string[], string[]];
  const give = (l: string[]) => (l.length === 0 ? undefined : c.asList ? l : l.join(', '));
  const good = 'https://ok.test';
  app.use(M.cors({ origin: c.dynamic ? [good] : good, methods: give(verbs), allowedHeaders: give(allow), exposedHeaders: give(expose), maxAge: c.age, credentials: c.creds }));
  app.get('/x', answer(c.ends)); app.post('/x', answer(c.ends)); app.options('/x', () => fail('options: a preflight reaches the handler', {}));
  const headers = { origin: good, 'access-control-request-method': c.corsMethod };
  const pre = await ask(app, '/x', { method: 'OPTIONS', headers });
  const list = (r: Response, name: string, expected: string[]) => { if (!same(names(r.headers.get(name)), names(expected.join(',')))) fail(`options: cors() sends another ${name} than its option says`, { got: r.headers.get(name), expected, ends: c.ends }); };
  list(pre, 'access-control-allow-methods', verbs.length ? verbs : ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
  list(pre, 'access-control-allow-headers', allow.length ? allow : ['Content-Type', 'Authorization']);
  if (pre.headers.get('access-control-max-age') !== (c.age >= 0 ? String(Math.floor(c.age)) : null)) fail('options: cors() sends another max-age than its option says', { got: pre.headers.get('access-control-max-age'), age: c.age });
  for (let i = 0; i < 2; i++) {
    const r = await ask(app, c.ends === 'missing' ? '/none' : '/x', { method: c.corsMethod, headers });
    if (r.status !== statusOf(c.ends)) fail('options: cors() changes the status', { got: r.status, ends: c.ends });
    list(r, 'access-control-expose-headers', expose);
    if (r.headers.get('access-control-allow-origin') !== good || (r.headers.get('access-control-allow-credentials') === 'true') !== c.creds) fail('options: cors() lets the page not read a reply', { ends: c.ends, headers: [...r.headers] });
    if (!names(r.headers.get('vary')).includes('origin')) fail('options: cors() forgets Vary: Origin', { ends: c.ends });
  }
  return [`cors:${c.side}:${c.ends}:${c.dynamic}`];
};

const runCsrf = async (c: Extract<Case, { kind: 'csrf' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const cookieName = c.cookie.replace(/[^\w-]/g, '') || undefined;
  const headerName = c.head.replace(/[^\w-]/g, '') || undefined;
  let ran = 0;
  const { use, ...route } = { use: app.use(M.csrf({ ignoreMethods: c.ignore.length ? c.ignore : undefined, cookieName, headerName, requireToken: c.need })), h: () => { ran++; return 'ok'; } };
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) app[m]('/x', route.h);
  const ignored = (c.ignore.length ? c.ignore : ['GET', 'HEAD', 'OPTIONS']).map((m) => m.toUpperCase());
  const seen: string[] = [];
  for (const q of c.csrfReqs) {
    const method = q.method === 'HEAD' ? 'GET' : q.method;
    const [a, b] = [q.cookieTok, q.headTok].map((x) => byteSafe(x).replace(/[;,"\\ %]/g, '')) as [string, string];
    const right = q.name === 'right';
    // Not a plain object: a header can be called __proto__
    const headers = new Map([['origin', 'http://localhost'], ['host', 'localhost']]);
    if (a) headers.set('cookie', `other=1; ${right ? cookieName ?? 'csrf_token' : 'csrf_token'}=${a}`);
    if (b) headers.set(right ? headerName ?? 'x-csrf-token' : 'x-csrf-token', b);
    const named = right || (!cookieName && !headerName);
    if (!named && (cookieName === 'csrf_token' || !cookieName || !headerName || headerName.toLowerCase() === 'x-csrf-token')) continue;
    const good = ignored.includes(method) || !c.need || (named && a !== '' && a === b);
    ran = 0;
    const r = await ask(app, '/x', { method, headers: new Headers([...headers]) });
    if ((ran === 1) !== good || r.status !== (good ? 200 : 403)) fail(ran ? 'options: csrf() lets a request without the right token in' : 'options: csrf() refuses a good request', { method, a, b, right, status: r.status, body: await r.text() });
    seen.push(`csrf:${c.side}:${good}:${c.need}`);
  }
  return seen;
};

const runTrace = async (c: Extract<Case, { kind: 'trace' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const lines: any[] = []; const spans: any[] = []; const printed: string[] = [];
  const log = console.log;
  console.log = (...a: any[]) => { printed.push(a.map(String).join(' ')); };
  t.cleanup(() => { console.log = log; });
  const skip = c.skipAt ? (_: any, path: string) => path.includes(c.skipAt) : undefined;
  app.use(M.logger({ onLog: (e: any) => lines.push(e), requestId: c.requestId, skip }));
  app.use(M.logger({ format: c.format, requestId: c.requestId, skip }));
  app.use(M.tracing({ serverTiming: c.serverTiming, exposeTraceparent: c.exposeTraceparent, onSpan: (s: any) => spans.push(s) }));
  app.get('/*', answer(c.ends));
  for (const q of c.traced) {
    const path = `/${oneLine(clean(q.path)).replace(/^\/+/, '').replaceAll('#', '')}`;
    const headers: Record<string, string> = {};
    const parent = byteSafe(q.parent); const rid = byteSafe(q.rid);
    if (parent) headers.traceparent = parent;
    if (rid) headers['x-request-id'] = rid;
    let req: Request; try { req = new Request(`http://localhost${path}`, { headers }); } catch { continue; }
    lines.length = spans.length = printed.length = 0;
    const r: Response = await app.fetch(req);
    if (r.status !== (c.ends === 'missing' ? 200 : statusOf(c.ends))) fail('options: logger() or tracing() changes the status', { got: r.status, ends: c.ends, path });
    // As the app sees it: the router may write the address in its plain form
    const skipped = Boolean(c.skipAt) && lines.length === 0;
    if (lines.length !== printed.length || lines.length > 1 || (!c.skipAt && lines.length !== 1)) fail('options: logger() writes another number of lines than there are requests', { lines: lines.length, printed: printed.length, path });
    if (!skipped) {
      if (c.skipAt && lines[0].path.includes(c.skipAt)) fail('options: logger() writes a request that skip() leaves out', lines[0]);
      if (/[?#]/.test(lines[0].path) || lines[0].method !== 'GET') fail('options: logger() writes the query or a wrong method', lines[0]);
      if (/[\r\n]/.test(printed[0]!)) fail('options: a request writes a second line into the log', printed[0]);
      if (c.format === 'json' && JSON.parse(printed[0]!).path !== lines[0].path) fail('options: logger() writes another path as JSON', printed[0]);
      const id = r.headers.get('x-request-id');
      if (c.requestId ? !id || id !== lines[0].requestId : id !== null || 'requestId' in lines[0]) fail('options: the request id of the reply and of the log differ', { id, line: lines[0], on: c.requestId });
    }
    if (spans.length !== 1) fail('options: tracing() gives another number of spans than there are requests', { spans: spans.length, ends: c.ends });
    const s = spans[0];
    const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(parent.toLowerCase());
    const valid = m && m[1] !== 'ff' && !/^0+$/.test(m[2]!) && !/^0+$/.test(m[3]!);
    if (valid ? s.traceId !== m[2] || s.parentSpanId !== m[3] : s.parentSpanId !== undefined) fail('options: tracing() does not go on with the trace of the caller', { parent, span: s });
    if (!/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(s.traceparent) || s.traceparent.split('-')[1] !== s.traceId || s.spanId === s.parentSpanId) fail('options: tracing() makes a wrong traceparent', s);
    if (s.status !== r.status || !(s.durationMs >= 0) || s.path.includes('?')) fail('options: a span tells something else than the reply', { span: s, status: r.status });
    if (c.ends !== 'throw' && r.headers.get('traceparent') !== (c.exposeTraceparent ? s.traceparent : null)) fail('options: exposeTraceparent does not decide about the header', { got: r.headers.get('traceparent'), on: c.exposeTraceparent, ends: c.ends });
    const timing = r.headers.get('server-timing');
    const name = c.serverTiming === false ? null : (c.serverTiming || 'app').replace(/[^a-zA-Z0-9_.-]/g, '');
    if (c.ends !== 'throw' && (name ? !new RegExp(`^${name.replace(/\./g, '\\.')};dur=\\d+\\.\\d\\d$`).test(timing ?? '') : timing !== null)) fail('options: serverTiming does not decide about the header', { timing, name, ends: c.ends });
  }
  return [`trace:${c.side}:${c.ends}:${c.format}`];
};

const runEtag = async (c: Extract<Case, { kind: 'etag' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side === 'etag' ? 'main' : c.side);
  const { etag } = c.side === 'etag' ? await t.lib('etag') : M;
  const retained = c.keep.map((x) => x.replace(/[^\w-]/g, '')).filter(Boolean);
  const maxSize = Math.max(0, c.maxSize);
  const body = 'x'.repeat(Math.min(Math.max(0, c.size), 100_000));
  let version = 'a';
  app.use(etag({ weak: c.weak, retainedHeaders: retained.length ? retained : undefined, maxSize }));
  app.get('/x', (ctx: any) => {
    const headers = { 'x-mine': '1', 'cache-control': 'max-age=5', 'content-type': 'text/plain' };
    if (c.tagEnds === 'shared') return SHARED.clone();
    if (c.tagEnds === 'json') { ctx.setHeader('x-mine', '1'); return { version, body }; }
    return new Response(version + body, { headers: c.tagEnds === 'own' ? { ...headers, etag: `"${version}"` } : headers });
  });
  const first = await ask(app, '/x', { method: c.tagMethod });
  const full = await first.text();
  const tag = first.headers.get('etag');
  const bytes = c.tagEnds === 'json' ? JSON.stringify({ version, body }).length : body.length + 1;
  // 201 gets none. The tag of the app stays, whatever the size.
  const expectTag = c.tagEnds === 'shared' ? false : c.tagEnds === 'own' || bytes <= maxSize;
  if ((tag !== null) !== expectTag && !(c.tagMethod === 'HEAD' && !tag)) fail(tag ? 'options: etag() reads a body over maxSize' : 'options: etag() gives no tag', { tag, bytes, maxSize, ends: c.tagEnds });
  if (tag && c.tagEnds !== 'own' && tag.startsWith('W/') !== c.weak) fail('options: weak does not decide about the tag', { tag, weak: c.weak });
  if (c.tagMethod === 'GET' && c.tagEnds !== 'shared' && c.tagEnds !== 'json' && full !== version + body) fail('options: etag() changes the body', { length: full.length, expected: bytes });
  if (!tag) return [`etag:${c.side}:none`];
  const known = { same: tag, other: '"zzz"', list: `"q,\\"", ${tag.replace(/^W\//, '')} , "b"`, star: '*', none: '' }[c.ask];
  const hit = c.ask !== 'other' && c.ask !== 'none';
  const again = await ask(app, '/x', { method: c.tagMethod, headers: known ? { 'if-none-match': known } : {} });
  if (again.status !== (hit ? 304 : 200)) fail(hit ? 'options: etag() sends a body again that the client has' : 'options: etag() answers 304 for another version', { ask: known, tag, status: again.status });
  if (hit) {
    if ((await again.text()) !== '' || again.headers.get('etag') !== tag) fail('options: a 304 has a body or another tag', { tag: again.headers.get('etag') });
    for (const h of ['x-mine', 'cache-control', 'content-type']) {
      const kept = retained.length ? retained.some((x) => x.toLowerCase() === h) : h === 'cache-control';
      if (again.headers.has(h) !== (kept && first.headers.has(h))) fail('options: retainedHeaders does not decide about a 304', { h, retained, got: [...again.headers] });
    }
  }
  version = 'b';
  const changed = await ask(app, '/x', { method: c.tagMethod, headers: { 'if-none-match': tag } });
  if (changed.status !== 200) fail('options: etag() answers 304 for another version', { status: changed.status, ends: c.tagEnds });
  return [`etag:${c.side}:${c.tagEnds}:${hit}`];
};

const runIdem = async (c: Extract<Case, { kind: 'idem' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const clock = clockOf(t, true);
  const headerName = c.headerName.replace(/[^\w-]/g, '') || 'idempotency-key';
  const maxKnownKeys = Math.max(1, c.maxKnownKeys);
  const ttlMs = Math.max(1000, c.ttlMs);
  const maxSize = Math.max(0, c.maxSize);
  app.use(M.idempotency({ headerName, ignoreHeaders: c.ignoreHeaders, maxKnownKeys, maxSize, maxBytes: Math.max(0, c.maxBytes), ttlMs }));
  let ran = 0;
  const h = async (ctx: any) => { ran++; const text = ctx.req.method === 'GET' ? '' : await ctx.req.text(); return new Response(`${ran}:${text}`, { headers: { 'content-type': 'text/x' } }); };
  app.post('/x', h).get('/x', h);
  const known = new Map<string, { until: number; body: string; extra: string; reply: string }>();
  const seen = new Set<string>();
  const ignored = c.ignoreHeaders.map((x) => x.toLowerCase());
  for (const q of c.retries) {
    clock.skip(Math.max(0, q.wait));
    const key = byteSafe(q.key); const extra = byteSafe(q.extra); const body = clean(q.body);
    const headers: Record<string, string> = { 'content-type': 'text/plain' };
    if (key) headers[headerName] = key;
    if (extra) headers['X-Team'] = extra;
    const before = ran;
    const r = await ask(app, '/x', q.get ? { headers } : { method: 'POST', body, headers });
    const reply = await r.text();
    const runs = ran - before;
    const old = key ? known.get(key) : undefined;
    if (!key || q.get) { if (runs !== 1) fail('options: idempotency() answers a request that has no key, or is a GET', { status: r.status, reply }); continue; }
    if (old && Date.now() < old.until) {
      if (runs !== 0) fail('options: idempotency() runs a request a second time', { key, headerName, status: r.status });
      const strange = !ignored.includes('x-team') && old.extra !== extra;
      const kept = old.reply.length <= maxSize && old.reply.length <= c.maxBytes;
      if (strange) { if (r.status !== 409 && !(r.status === 422 && old.body !== body)) fail('options: idempotency() replays for another caller header', { status: r.status, reply }); }
      else if (old.body !== body) { if (r.status !== 422 && r.status !== 409) fail('options: idempotency() replays for another body', { status: r.status, reply }); }
      else if (r.status === 200) { if (reply !== old.reply || r.headers.get('content-type') !== 'text/x' || r.headers.get('x-idempotent-replayed') !== 'true') fail('options: idempotency() replays another reply', { reply, old }); if (!kept) fail('options: idempotency() keeps a reply over its limit', { size: reply.length, maxSize, maxBytes: c.maxBytes }); }
      else if (r.status !== 409 || (kept && known.size === 1 && c.maxBytes > 5000)) fail('options: idempotency() has lost a reply that fits', { status: r.status, reply, maxSize, maxBytes: c.maxBytes });
      seen.add(`idem:${c.side}:again:${r.status}`);
    } else {
      const alive = [...known.values()].filter((x) => Date.now() < x.until).length;
      // One caller can use half of the room
      if (r.status === 503) { if (runs !== 0 || alive + 1 <= maxKnownKeys / 2) fail('options: idempotency() refuses a new key while there is room', { alive, maxKnownKeys }); seen.add(`idem:${c.side}:full`); continue; }
      if (runs !== 1 || r.status !== 200) fail('options: idempotency() refuses a new request', { status: r.status, reply, key });
      if (alive >= maxKnownKeys) fail('options: idempotency() knows more keys than maxKnownKeys', { alive, maxKnownKeys });
      known.set(key, { until: Date.now() + ttlMs, body, extra, reply });
      seen.add(`idem:${c.side}:new`);
    }
  }
  return [...seen];
};

let pairs: Promise<any[]> | undefined;
const keyPairs = () => (pairs ??= Promise.all([0, 1, 2].map(async (i) => {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  return { i, sign: k.privateKey, jwk: { ...(await crypto.subtle.exportKey('jwk', k.publicKey)), kid: `k${i}`, alg: 'ES256', use: 'sig' } };
})));
const b64 = (v: unknown): string => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');

/** The keys of a login service change: a key that is gone may be used no longer than `jwksCacheTtlMs`. */
const runJwks = async (c: Extract<Case, { kind: 'jwks' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const all = await keyPairs();
  const clock = clockOf(t, true);
  const jwksCacheTtlMs = Math.max(1, c.keepMs);
  let served = [all[0]]; let isDown = false; let asked = 0;
  const own = globalThis.fetch;
  (globalThis as any).fetch = async () => { asked++; if (isDown) throw new Error('down'); lastAsked = Date.now(); has = [...served]; return Response.json({ keys: served.map((k) => k.jwk) }); };
  t.cleanup(() => { globalThis.fetch = own; });
  let has: any[] = []; let lastAsked = -Infinity;
  app.get('/x', M.bareAuth({ jwksUri: 'https://login.test/keys', algorithms: ['ES256'], jwksCacheTtlMs }), (ctx: any) => ({ sub: ctx.user.sub }));
  const seen = new Set<string>();
  for (const a of c.acts) {
    const k = all[Math.abs(a.key) % 3];
    if (a.act === 'wait') clock.skip(Math.max(0, a.ms));
    else if (a.act === 'rotate') served = [k];
    else if (a.act === 'down') isDown = !isDown;
    else {
      const head = `${b64({ alg: 'ES256', kid: `k${k.i}`, typ: 'JWT' })}.${b64({ sub: 'ann', exp: Math.floor(Date.now() / 1000) + 3600 })}`;
      const sig = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k.sign, Buffer.from(head))).toString('base64url');
      const before = asked;
      const r = await ask(app, '/x', { headers: { authorization: `Bearer ${head}.${sig}` } });
      if (asked - before > 2) fail('options: one request asks for the keys more than twice', asked - before);
      const fresh = Date.now() - lastAsked < jwksCacheTtlMs;
      const ok = has.includes(k) && fresh;
      if (r.status === 200 && !ok) fail('options: a key is used longer than jwksCacheTtlMs', { key: k.i, age: Date.now() - lastAsked, jwksCacheTtlMs, has: has.map((x) => x.i) });
      if (r.status !== 200 && ok) fail('options: a good key is refused', { key: k.i, status: r.status });
      if (r.status !== 200 && served.includes(k) && !isDown && !fresh) fail('options: the keys are not loaded again after jwksCacheTtlMs', { key: k.i, age: Date.now() - lastAsked });
      seen.add(`jwks:${c.side}:${r.status}:${isDown}`);
      // After a failure it waits for a second of the real clock
      if (isDown && asked > before) return [...seen];
    }
  }
  return [...seen];
};

const runLimit = async (c: Extract<Case, { kind: 'limit' }>, t: Target): Promise<string[]> => {
  const { M, app } = await appOf(t, c.side);
  const clock = clockOf(t, true);
  const max = Math.max(1, c.max);
  app.use(M.rateLimit({ max, windowMs: 1000, perWorker: c.perWorker, keyGenerator: (ctx: any) => ctx.req.headers.get('x-who') }));
  app.get('/x', () => 'ok');
  const windows = new Map<number, { n: number; end: number }>();
  for (const h of c.hits) {
    clock.skip(Math.max(0, h.ms));
    let w = windows.get(h.who);
    if (!w || Date.now() >= w.end) windows.set(h.who, (w = { n: 0, end: Date.now() + 1000 }));
    w.n++;
    const r = await ask(app, '/x', { headers: { 'x-who': `w${h.who}` } });
    if (r.status !== (w.n > max ? 429 : 200) || r.headers.get('x-ratelimit-remaining') !== String(Math.max(0, max - w.n))) fail('options: rateLimit() counts wrong', { status: r.status, count: w.n, max, left: r.headers.get('x-ratelimit-remaining') });
  }
  return [`limit:${c.side}:${c.perWorker}`];
};

const runCtx = async (c: Extract<Case, { kind: 'ctx' }>, t: Target): Promise<string[]> => {
  const { app } = await appOf(t, c.side);
  const name = c.name.replace(/[^\w-]/g, '') || 'a';
  const place = { path: `/${c.path.replace(/[^\w/]/g, '')}`, domain: c.domain.replace(/[^\w.]/g, '') || undefined, secure: c.secure, sameSite: c.sameSite || undefined };
  const instance = c.instance === null ? undefined : clean(c.instance);
  app.get('/set', (ctx: any) => { ctx.setCookie(name, byteSafe(c.val), place); return ctx.json({}); });
  app.get('/del', (ctx: any) => { ctx.deleteCookie(name, place); return ctx.json({}); });
  app.get('/plain', (ctx: any) => { ctx.deleteCookie(name); return ctx.json({}); });
  app.get('/bad', (ctx: any) => ctx.problem(409, { detail: clean(c.val), ...(instance === undefined ? {} : { instance }) }));
  app.post('/body', async (ctx: any) => { const v = await ctx.jsonBodySyncOrAsync(); return { got: v === undefined ? 'none' : v }; });
  const later: any = {};
  app.get('/late/:id', (ctx: any) => { ctx.detach?.(); later.ctx = ctx; return 'ok'; });
  const parts = async (path: string) => {
    const list = (await ask(app, path)).headers.getSetCookie();
    if (list.length !== 1) fail('options: a cookie is not one header', list);
    const [head, ...rest] = list[0]!.split(/; ?/);
    return { name: head!.slice(0, head!.indexOf('=')), value: head!.slice(head!.indexOf('=') + 1), at: Object.fromEntries(rest.map((x) => { const i = x.indexOf('='); return i < 0 ? [x.toLowerCase(), true] : [x.slice(0, i).toLowerCase(), x.slice(i + 1)]; })) as any };
  };
  // A browser only removes the cookie with the same name, path and domain
  const [set, del, plain] = [await parts('/set'), await parts('/del'), await parts('/plain')];
  if (del.name !== set.name || del.at.path !== set.at.path || del.at.domain !== set.at.domain || del.value !== '' || Number(del.at['max-age']) !== 0) fail('options: deleteCookie() does not remove what setCookie() set', { set, del });
  if (Boolean(del.at.secure) !== Boolean(set.at.secure)) fail('options: deleteCookie() leaves out Secure', { set, del });
  if (plain.at.path !== '/') fail('options: deleteCookie() without a path only works on some pages', plain);
  const bad = await ask(app, '/bad?x=1');
  const b: any = await bad.json();
  if (bad.status !== 409 || b.status !== 409 || b.instance !== (instance ?? '/bad') || b.detail !== clean(c.val)) fail('options: problem() gives other details', { b, instance });
  const type = byteSafe(c.type);
  const raw = clean(c.body);
  const r = await ask(app, '/body', { method: 'POST', body: raw, headers: { 'content-type': type } });
  let want: any; let valid = true; try { want = JSON.parse(raw); } catch { valid = false; }
  const isJson = /^(application\/json|[^;]*\+json)\s*(;|$)/i.test(type);
  if (isJson && valid && !/__proto__|constructor|prototype/.test(raw)) { const got: any = r.status === 200 ? (await r.json() as any).got : r.status; if (!same(got, want)) fail('options: jsonBodySyncOrAsync() reads another body', { got, want, type }); }
  else if (r.status !== 200 && r.status !== 400 && r.status !== 415) fail('options: jsonBodySyncOrAsync() fails on a wrong body', { status: r.status, raw, type });
  if (c.side === 'main') {
    await ask(app, '/late/one'); const kept = later.ctx; await ask(app, '/late/two');
    if (kept.params.id !== 'one' || typeof kept.ip !== 'string' || kept.signal.aborted) fail('options: detach() does not keep ctx for later', { id: kept.params.id });
  }
  return [`ctx:${c.side}:${isJson}:${valid}`];
};

/** Bun takes the type of a file from its name, the others from its header: here both say the same. */
const EXT: Record<string, string> = { 'image/png': 'png', 'text/html': 'html', 'text/plain': 'txt' };
const base = (m: string) => m.split(';')[0]!.trim().toLowerCase();

const runUpload = async (c: Extract<Case, { kind: 'upload' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const allowed = c.allowed.map((x) => x.trim()).filter(Boolean);
  const maxFields = Math.max(0, c.maxFields);
  const got: string[] = [];
  const app = new BareJS().post('/x', async (ctx: any) => {
    got.length = 0;
    if (c.way === 'upload') { const u = await ctx.upload({ allowedTypes: allowed.length ? allowed : undefined }); for (const f of u.files) got.push(`${f.fieldName}:${f.size}`); }
    else for await (const p of ctx.uploadStream({ allowedTypes: allowed.length ? allowed : undefined, maxFields })) {
      if (p.type === 'field') { got.push(p.fieldName); continue; }
      let n = 0; for await (const x of p.stream) n += x.length;
      got.push(`${p.fieldName}:${n}`);
    }
    return got;
  });
  const parts = c.parts.slice(0, 10).map((p, i) => ({ ...p, name: `f${i}`, mime: byteSafe(p.mime), size: Math.min(Math.max(0, p.size), 5000) }));
  const bytes = Buffer.concat([...parts.map((p) => Buffer.from(`--B\r\nContent-Disposition: form-data; name="${p.name}"${p.file ? `; filename="a.${EXT[base(p.mime)] ?? 'bin'}"` : ''}\r\n${p.file && p.mime ? `Content-Type: ${p.mime}\r\n` : ''}\r\n${'x'.repeat(p.size)}\r\n`)), Buffer.from('--B--\r\n')]);
  const size = Math.max(1, c.chunk); let at = 0;
  const stream = new ReadableStream({ pull(x) { if (at >= bytes.length) x.close(); else x.enqueue(new Uint8Array(bytes.subarray(at, at += size))); } });
  const r = await ask(app, '/x', { method: 'POST', body: stream, duplex: 'half', headers: { 'content-type': 'multipart/form-data; boundary=B' } } as any);
  const list = allowed.map((x) => x.toLowerCase());
  const wrong = parts.some((p) => p.file && list.length > 0 && p.mime !== '' && !list.includes(base(p.mime)));
  const unsure = parts.some((p) => p.file && list.length > 0 && p.mime === '');
  const tooMany = c.way === 'stream' && parts.filter((p) => !p.file).length > maxFields;
  if (r.status === 200) {
    if (wrong) fail(`options: a file of a type that is not allowed gets in through ${c.way}`, { allowed, parts });
    if (tooMany) fail('options: more fields than maxFields get in', { maxFields, parts: parts.length });
    const want = parts.filter((p) => p.file || c.way === 'stream').map((p) => (p.file ? `${p.name}:${p.size}` : p.name));
    if (!same(await r.json(), want)) fail('options: an upload arrives changed', { got, want });
  } else if (!wrong && !tooMany && !unsure) fail('options: a good upload is refused', { status: r.status, body: await r.text(), way: c.way });
  else if (r.status !== 415 && r.status !== 413) fail('options: a refused upload gets a wrong status', { status: r.status, wrong, tooMany });
  return [`upload:${c.way}:${r.status}`];
};

const runEdge = async (c: Extract<Case, { kind: 'edge' }>, t: Target): Promise<string[]> => {
  const { BareEdge } = await t.lib('edge');
  const app = new BareEdge();
  const waits: any[] = []; const executionCtx = { waitUntil: (p: any) => waits.push(p), passThroughOnException() {} };
  const stop = new AbortController();
  const name = c.head.replace(/[^\w-]/g, '') || 'x-a';
  const vals = c.vals.map(clean);
  let gone = 0; let off: any;
  app.post('/x', async (ctx: any) => {
    if (ctx.executionCtx !== executionCtx || ctx.env.K !== 1) fail('options: ctx.executionCtx or ctx.env is another object', {});
    if (c.what === 'late') { stop.abort(); await sleep(0); }
    off = ctx.onAbort(() => { gone++; throw new Error('of the callback'); });
    if (c.what === 'off') off();
    if (ctx.signal.aborted !== (c.what === 'late')) fail('options: ctx.signal does not follow the request', { what: c.what });
    if (c.what === 'signal' || c.what === 'off') stop.abort();
    const text = await ctx.textBody().catch((e: any) => `error ${e.name}`);
    for (const v of vals) ctx.appendHeader(name, v.replace(/[^\x20-\x7e\r\n]/g, ''));
    return ctx.json({ text });
  });
  const stray = (e: any) => { if (e?.message !== 'of the callback') throw e; };
  process.on('uncaughtException', stray); t.cleanup(() => process.off('uncaughtException', stray));
  const req = new Request('http://x.test/x', { method: 'POST', body: clean(c.body), headers: { 'content-type': 'text/plain' }, signal: stop.signal });
  const r: Response = await app.fetch(req, { K: 1 }, executionCtx);
  await sleep(1);
  if (gone !== (c.what === 'signal' || c.what === 'late' ? 1 : 0)) fail('options: onAbort() runs another number of times', { gone, what: c.what });
  if (r.status !== 200) fail('options: a handler with appendHeader() fails', { status: r.status, body: await r.text() });
  const body: any = await r.json();
  if (c.what === 'env' && body.text !== await new Request('http://x.test/x', { method: 'POST', body: clean(c.body) }).text()) fail('options: textBody() reads another text', { got: body.text, sent: c.body });
  if (vals.length > 0 && !['content-type', 'vary', 'content-length'].includes(name.toLowerCase())) {
    const sent = vals.map((v) => v.replace(/[^\x20-\x7e\r\n]/g, '').replace(/[\r\n\0]+/g, '').trim());
    const got = name.toLowerCase() === 'set-cookie' ? r.headers.getSetCookie() : r.headers.get(name);
    if (Array.isArray(got) ? !same(got, sent) : got?.replace(/\s*,\s*/g, ',') !== sent.join(',').replace(/\s*,\s*/g, ',').trim()) fail('options: appendHeader() loses a value', { name, got, sent });
  }
  return [`edge:${c.what}`];
};

const runHtml = async (c: Extract<Case, { kind: 'html' }>, t: Target): Promise<string[]> => {
  const val = clean(c.val);
  const headers: Record<string, string> = { 'X-Mine': byteSafe(c.head) };
  const type = byteSafe(c.type);
  if (type) headers['Content-Type'] = type;
  const status = c.status >= 200 && c.status < 600 && ![204, 205, 304].includes(c.status) ? c.status : 200;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  let r: Response; let want: string;
  if (c.from === 'jsx' || c.from === 'stream' || c.from === 'jsxraw') {
    const { jsx, htmlResponse, streamResponse, raw } = await t.lib('jsx');
    if (c.from === 'jsxraw') { r = raw(val).toResponse(status, headers); want = val; }
    else { const node = jsx('p', { title: val, children: [val, raw('<b>1</b>')] }); r = await (c.from === 'jsx' ? htmlResponse : streamResponse)(node, status, headers); want = `<p title="${esc(val)}">${esc(val)}<b>1</b></p>`; }
  } else {
    const { html, raw } = await t.lib(c.from === 'html' ? 'html' : c.from === 'edge' ? 'edge' : undefined);
    r = html`<p title="${val}">${[val, raw('<b>1</b>')]}</p>`.toResponse(status, headers);
    want = `<p title="${esc(val)}">${esc(val)}<b>1</b></p>`;
    if (await exact(raw(val).toResponse()) !== val) fail('options: raw() changes its text', val);
  }
  const got = (await exact(r)).replace(/&#0*39;|&#x27;|&apos;/gi, "'");
  if (got !== want) fail('options: a page has other text than it was given', { from: c.from, got, want });
  if (r.status !== status || (type ? r.headers.get('content-type') !== type : !/^text\/html; ?charset=utf-8$/i.test(r.headers.get('content-type') ?? '')) || (r.headers.get('x-mine') ?? '') !== headers['X-Mine']) fail('options: a page has another status or other headers', { from: c.from, status: r.status, headers: [...r.headers] });
  return [`html:${c.from}`];
};

const RUN: Record<Case['kind'], (c: any, t: Target) => Promise<string[]>> = { secure: runSecure, cors: runCors, csrf: runCsrf, trace: runTrace, etag: runEtag, idem: runIdem, jwks: runJwks, limit: runLimit, ctx: runCtx, upload: runUpload, edge: runEdge, html: runHtml };
const SIDES = ['main', 'edge'] as const;
const ENDS: Ends[] = ['json', 'response', 'shared', 'null', 'throw', 'missing', 'own'];
const TP = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
const TEXTS = ['a', '', 'ລາວ', '<b>"\'&', 'a\r\nx: y', '😀', 'a b', '; path=/x'];

const gens: Record<Case['kind'], (r: Rng, side: Side) => Case> = {
  secure: (r, side) => { const p = (...own: string[]): Pol => r.pick([null, null, false, ...own]); return { kind: 'secure', side, ends: r.pick(ENDS), frameOptions: p('SAMEORIGIN'), hsts: p('max-age=1'), referrerPolicy: p('no-referrer'), noSniff: r.bool(), permissionsPolicy: p('camera=()'), crossOriginOpenerPolicy: p('same-origin'), crossOriginResourcePolicy: p('same-site'), csp: p("default-src 'self'") }; },
  cors: (r, side) => { const l = (from: string[]) => Array.from({ length: r.int(0, 3) }, () => r.pick(from)); return { kind: 'cors', side, ends: r.pick(ENDS.filter((e) => e !== 'throw')), verbs: l(['GET', 'POST', 'PURGE']), allow: l(['X-A', 'content-type']), expose: l(['X-B', 'etag']), asList: r.bool(), dynamic: r.bool(), age: r.pick([0, 600, 1.5, -1]), creds: r.bool(), corsMethod: r.pick(['GET', 'POST']) }; },
  csrf: (r, side) => ({ kind: 'csrf', side, ignore: r.pick([[], ['get'], ['GET', 'POST'], ['put']]), cookie: r.pick(['', 'tok', 'csrf_token']), head: r.pick(['', 'X-Tok', 'x-csrf-token']), need: r.bool(0.8), csrfReqs: Array.from({ length: r.int(1, 6) }, () => ({ method: r.pick(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), cookieTok: r.pick(['', 'abc', 'abd', 'x']), headTok: r.pick(['', 'abc', 'abd', 'x']), name: r.pick(['right', 'right', 'default'] as const) })) }),
  trace: (r, side) => ({ kind: 'trace', side, serverTiming: r.pick([false, 'app', 'db.x', 'a b;"', ''] as const), exposeTraceparent: r.bool(), requestId: r.bool(), skipAt: r.pick(['', '', 'health']), format: r.pick(['json', 'pretty'] as const), ends: r.pick(ENDS.filter((e) => e !== 'missing')), traced: Array.from({ length: r.int(1, 4) }, () => ({ path: r.pick(['x', 'health', 'a?q=health', 'x%0ay', '', text(r)]), parent: r.pick(['', TP, TP.toUpperCase(), TP.replace('00-', 'ff-'), `00-${'0'.repeat(32)}-b7ad6b7169203331-01`, `${TP}-x`, text(r)]), rid: r.pick(['', 'r-1', 'x'.repeat(300), text(r)]) })) }),
  etag: (r, side) => ({ kind: 'etag', side: r.bool(0.3) ? 'etag' : side, weak: r.bool(), keep: r.pick([[], [], ['X-Mine'], ['x-mine', 'Cache-Control'], ['content-type']]), maxSize: r.pick([10_000_000, 100, 101, 0]), size: r.pick([0, 1, 99, 100, 5000]), tagEnds: r.pick(['json', 'response', 'shared', 'own'] as const), ask: r.pick(['same', 'other', 'list', 'star', 'none'] as const), tagMethod: r.pick(['GET', 'GET', 'HEAD'] as const) }),
  idem: (r, side) => ({ kind: 'idem', side, headerName: r.pick(['', 'X-Once']), ignoreHeaders: r.pick([[], ['X-Team'], ['x-team', 'x-b']]), maxKnownKeys: r.pick([1, 2, 4, 1000]), maxSize: r.pick([10_000, 5, 0]), maxBytes: r.pick([100_000, 10, 600]), ttlMs: r.pick([1000, 60_000]), retries: Array.from({ length: r.int(2, 12) }, () => ({ key: r.pick(['a', 'a', 'b', 'c', '', 'k'.repeat(600)]), body: r.pick(['x', 'x', 'y', 'ລາວ'.repeat(9)]), extra: r.pick(['', '', '1', '2']), wait: r.pick([0, 0, 0, 500, 1000, 60_000]), get: r.bool(0.1) })) }),
  jwks: (r, side) => ({ kind: 'jwks', side, keepMs: r.pick([1000, 20_000, 300_000]), acts: Array.from({ length: r.int(2, 14) }, () => ({ act: r.pick(['ask', 'ask', 'ask', 'rotate', 'wait', 'wait', 'down'] as const), key: r.int(0, 2), ms: r.pick([1, 999, 1000, 14_999, 15_000, 20_000, 300_000]) })) }),
  limit: (r, side) => ({ kind: 'limit', side, max: r.int(1, 4), perWorker: r.bool(), hits: Array.from({ length: r.int(1, 20) }, () => ({ who: r.int(0, 2), ms: r.pick([0, 0, 0, 100, 999, 1000]) })) }),
  ctx: (r, side) => ({ kind: 'ctx', side, name: r.pick(['sid', '__Host-a', 'a']), val: r.bool(0.7) ? r.pick(TEXTS) : text(r), path: r.pick(['', 'a/b']), domain: r.pick(['', 'x.test']), secure: r.bool(), sameSite: r.pick(['', 'Strict', 'Lax', 'None'] as const), instance: r.pick([null, null, '/orders/1', '', 'ລາວ']), body: r.pick(['{"a":1}', '[1,"ລາວ"]', 'null', '5', '', '{broken', text(r)]), type: r.pick(['application/json', 'application/json; charset=utf-8', 'application/vnd.x+json', 'text/plain', 'APPLICATION/JSON']) }),
  upload: (r) => ({ kind: 'upload', way: r.pick(['upload', 'stream'] as const), allowed: r.pick([[], ['image/png'], ['IMAGE/PNG ', 'text/plain']]), maxFields: r.pick([0, 1, 2, 1000]), parts: Array.from({ length: r.int(1, 5) }, () => ({ name: 'f', file: r.bool(0.6), mime: r.pick(['image/png', 'Image/PNG; x=1', 'text/html', 'text/plain', 'image/pngx', '']), size: r.pick([0, 1, 50, 3000]) })), chunk: r.pick([1, 7, 100, 100_000]) }),
  edge: (r) => ({ kind: 'edge', what: r.pick(['signal', 'late', 'off', 'env', 'env'] as const), head: r.pick(['x-a', 'Set-Cookie', 'Link', 'Cache-Control']), vals: Array.from({ length: r.int(0, 3) }, () => r.pick(['a=1', 'b', 'c\r\nx: y', 'd, e'])), body: r.pick(TEXTS) }),
  html: (r) => ({ kind: 'html', from: r.pick(['html', 'main', 'edge', 'jsx', 'stream', 'jsxraw'] as const), val: r.bool(0.5) ? r.pick(TEXTS) : text(r), status: r.pick([200, 201, 404, 500]), head: r.pick(['', '1', 'a b']), type: r.pick(['', '', 'text/html', 'application/xhtml+xml']) })
};
const KINDS = Object.keys(gens) as Array<Case['kind']>;
/** Always the same choices, so that seeds stay the same. */
const steady = (n: number): Rng => { let s = n * 7919 + 1; const next = () => { s = (s * 48271) % 2147483647; return s / 2147483647; }; const r: any = { int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)), bool: (p = 0.5) => next() < p, pick: (l: any[]) => l[Math.floor(next() * l.length)], string: (k: number) => 'abcdefgh'.slice(0, k) }; return r; };

const area: Area<Case> = {
  id: 28, name: 'options', title: 'Options of the built-in middleware and of ctx', engines: ['bun', 'http'], timeoutMs: 15_000,
  free: ['path', 'parent', 'rid', 'serverTiming', 'val', 'body', 'key', 'extra', 'size', 'maxSize', 'maxBytes', 'maxKnownKeys', 'maxFields', 'ms', 'wait', 'age', 'chunk', 'cookieTok', 'headTok', 'head', 'instance', 'max'],
  seeds: KINDS.flatMap((kind, i) => SIDES.flatMap((side, k) => [0, 1, 2].map((n) => gens[kind](steady(i * 31 + k * 7 + n + 1), side)))),
  gen: (r: Rng): Case => gens[r.pick(KINDS)](r, r.pick(SIDES)),
  async run(c, t) {
    try { return await RUN[c.kind](c, t); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail(`options: a call fails (${c.kind})`, `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
