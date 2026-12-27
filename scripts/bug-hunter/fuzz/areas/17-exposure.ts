/** What leaves the server: error replies, the log, Set-Cookie, style attributes and security headers. Checked against models of the documented rules and of what a browser reads. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area, type Target } from '../core.ts';
import { exchange, headerSafe, oneLine, rawRequest } from '../net.ts';

const PLACES = ['handler', 'async', 'late', 'zero', 'zeroasync', 'mw', 'mwasync', 'afternext', 'derive', 'onrequest', 'notfound', 'onerror', 'serialize', 'stream'] as const;
type Place = (typeof PLACES)[number];
const SHAPES = ['error', 'string', 'object', 'null', 'status500', 'status503', 'status200', 'statusCode', 'cause', 'aggregate', 'frozen', 'getter', 'status404', 'status422'] as const;
type Shape = (typeof SHAPES)[number];
const ENDS = ['object', 'json', 'text', 'static', 'staticjson', 'response', 'shared', 'redirect', 'empty', 'status', 'problem', 'html', 'bytes'] as const;
type End = (typeof ENDS)[number];
interface ErrorCase { kind: 'error'; app: 'bare' | 'edge'; env: 'production' | 'unset' | 'test'; headers: boolean; throws: Array<{ place: Place; shape: Shape }> }
interface HeaderCase { kind: 'headers'; app: 'bare' | 'edge'; csp: 'none' | 'api' | 'own'; own: boolean; order: 'first' | 'last'; extra: Array<'cors' | 'compress' | 'etag' | 'timeout' | 'logger'>; ends: End[]; reqs: Array<{ method: string; to: number; path: 'route' | 'missing' | 'badjson' | 'badbody'; origin: boolean }> }
interface LogCase { kind: 'log'; how: 'pretty' | 'json' | 'sink' | 'mw' | 'mwjson' | 'mwsink'; gets: Array<{ path: string; query: string; id: string; fails: boolean }> }
interface CookieCase { kind: 'setcookie'; app: 'bare' | 'edge'; name: string; value: string; path: string | null; domain: string | null; sameSite: string | null; maxAge: number | null; http: boolean; secure: boolean; via: 'json' | 'text' | 'response' }
interface StyleCase { kind: 'style'; props: Array<{ prop: string; css: string }> }
type Case = ErrorCase | HeaderCase | LogCase | CookieCase | StyleCase;

const HIDDEN = 'S3CRET-DETAIL';
const env = (t: Target, value: string): void => {
  const before = process.env.NODE_ENV;
  t.cleanup(() => { if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before; });
  if (value === 'unset') delete process.env.NODE_ENV; else process.env.NODE_ENV = value;
};
interface Reply { status: number; body: string; headers: Array<[string, string]> }
type Send = (method: string, path: string, headers?: Array<[string, string]>, body?: string) => Promise<Reply | null>;
/** The main app behind a real socket, the edge app through `fetch()`. */
const open = async (t: Target, app: any, edge: boolean): Promise<Send> => {
  if (edge) {
    return async (method, path, headers = [], body) => {
      const res: Response = await app.fetch(new Request(`http://localhost${path}`, { method, headers, ...(body === undefined ? {} : { body }) }));
      let got = '';
      try { got = await res.text(); } catch { got = ''; }
      return { status: res.status, body: got, headers: [...res.headers] };
    };
  }
  const port = await t.serve(app);
  return async (method, path, headers = [], body) => {
    const x = (await exchange(port, [rawRequest(method, path, headers, body, true)], [method])).list[0];
    return x ? { status: x.status, body: x.body.toString(), headers: x.headers.map(([k, v]: any) => [String(k).toLowerCase(), String(v)]) } : null;
  };
};
const appOf = async (t: Target, edge: boolean): Promise<{ M: any; app: any }> => { const M = await t.lib(edge ? 'edge' : ''); return { M, app: new (edge ? M.BareEdge : M.BareJS)() }; };

// ---- errors

const thrown = (shape: Shape): unknown => {
  const e = (more: object = {}) => Object.assign(new Error(HIDDEN), more);
  switch (shape) {
    case 'string': return HIDDEN;
    case 'object': return { message: HIDDEN, secret: HIDDEN };
    case 'null': return null;
    case 'status500': return e({ status: 500 });
    case 'status503': return e({ status: 503 });
    case 'status200': return e({ status: 200 });
    case 'statusCode': return e({ statusCode: 404, code: 'ENOENT', path: `/srv/${HIDDEN}` });
    case 'cause': return new Error(HIDDEN, { cause: e() });
    case 'aggregate': return new AggregateError([e()], HIDDEN);
    case 'frozen': return Object.freeze(e());
    case 'getter': return { get message() { return HIDDEN; }, toString: () => HIDDEN };
    // The message of a 4xx is for the client, by design. The stack never is.
    case 'status404': return e({ status: 404 });
    case 'status422': return e({ status: 422 });
    default: return e();
  }
};
const runError = async (c: ErrorCase, t: Target): Promise<string[]> => {
  env(t, c.env);
  const seen: string[] = [];
  const edge = c.app === 'edge';
  for (const { place, shape } of c.throws.slice(0, 6)) {
    const { M, app } = await appOf(t, edge);
    if (edge && place === 'derive') continue;
    const boom = (): never => { throw thrown(shape); };
    if (c.headers) app.use(M.securityHeaders());
    if (place === 'derive') app.derive(async () => boom());
    if (place === 'onrequest') app.onRequest((x: any) => { if (/\/x$/.test((x.req ?? x).url)) boom(); });
    if (place === 'notfound') app.setNotFound(boom);
    if (place === 'onerror') app.onError(boom);
    const ok = (ctx: any) => ctx.json({ ok: 1 });
    const mws: any[] = place === 'mw' ? [boom] : place === 'mwasync' ? [async () => { await null; boom(); }] : place === 'afternext' ? [async (_: any, next: any) => { await next(); await sleep(0); boom(); }] : [];
    const handlers: Partial<Record<Place, any>> = {
      handler: (_ctx: any) => boom(), async: async (ctx: any) => { await ctx.req.text(); boom(); }, late: async (_ctx: any) => { await sleep(1); boom(); },
      zero: () => boom(), zeroasync: async () => { await null; boom(); }, onerror: (_ctx: any) => boom(),
      serialize: () => ({ get a() { return boom(); } }),
      stream: (_ctx: any) => new Response(new ReadableStream({ async pull(k) { await null; k.error(thrown(shape)); } }))
    };
    if (place !== 'notfound') app.get('/x', ...mws, handlers[place] ?? ok);
    app.get('/alive', ok);
    const send = await open(t, app, edge);
    const about = { app: c.app, env: c.env, place, shape };
    let r: Reply | null = null;
    // `app.fetch()` may hand an error of a stream to its caller, there is no server that could hide it
    try { r = await send('GET', '/x'); } catch (e) { if (!edge) throw e; }
    const all = JSON.stringify(r);
    const open4xx = shape === 'status404' || shape === 'status422';
    if (all.includes(HIDDEN) && !open4xx) fail(`exposure: an error reply shows the message of the error (${c.app}, ${place})`, { ...about, reply: r });
    if (/\bat .+[:(]\d+:\d+|node_modules|\/dist\/|"stack"/.test(all)) fail(`exposure: an error reply shows the stack (${c.app}, ${place})`, { ...about, reply: r });
    if (r && place !== 'stream' && r.status < 400) fail(`exposure: an error is answered with a success status (${c.app}, ${place})`, { ...about, reply: r });
    const next = await send('GET', '/alive');
    if (place !== 'derive' && next?.status !== 200) fail(`exposure: the server does not work after an error (${c.app}, ${place})`, { ...about, next });
    seen.push(`error:${c.app}:${place}:${shape}:${r?.status}`);
  }
  return seen;
};

// ---- security headers

const CSP: Record<HeaderCase['csp'], [string | undefined, string | undefined]> = {
  none: [undefined, undefined],
  api: ['strict-api', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"],
  own: ["default-src 'self'", "default-src 'self'"]
};
const runHeaders = async (c: HeaderCase, t: Target): Promise<string[]> => {
  env(t, 'production');
  const seen: string[] = [];
  const edge = c.app === 'edge';
  const { M, app } = await appOf(t, edge);
  const [csp, wantCsp] = CSP[c.csp];
  const sec = M.securityHeaders({ contentSecurityPolicy: csp });
  const more = c.extra.map((x) => (x === 'cors' ? M.cors({ origin: 'https://ok.test' }) : x === 'compress' ? M.compress?.({ minSize: 0 }) : x === 'etag' ? undefined : x === 'timeout' ? M.timeout?.(2000) : M.logger?.({ onLog() {} }))).filter(Boolean);
  if (c.order === 'first') app.use(sec, ...more); else app.use(...more, sec);
  const shared = new Response('shared');
  const make: Record<End, any> = {
    object: (ctx: any) => ({ id: ctx.query.id ?? 1 }), json: (ctx: any) => ctx.json({ a: 1 }), text: (ctx: any) => ctx.text('x'), static: () => 'static', staticjson: () => ({ a: 1 }),
    response: (_ctx: any) => new Response('r'), shared: () => shared.clone(), redirect: (ctx: any) => ctx.redirect('/a'), empty: (_ctx: any) => new Response(null, { status: 204 }), status: (ctx: any) => ctx.status(418).json({}),
    problem: (ctx: any) => (ctx.problem ? ctx.problem(409, 'no') : ctx.status(409).json({})), html: (ctx: any) => (ctx.html ? ctx.html('<p>') : ctx.text('p')), bytes: (_ctx: any) => new Response(new Uint8Array([1, 2]))
  };
  const ends = c.ends.length > 0 ? c.ends : ['object' as End];
  ends.forEach((end, i) => app.get(`/r${i}`, c.own ? (ctx: any, next: any) => { ctx.setHeader('X-Frame-Options', 'SAMEORIGIN'); return next(); } : (_: any, next: any) => next(), make[end]));
  ends.forEach((end, i) => app.get(`/p${i}`, make[end]));
  app.post('/json', async (ctx: any) => ctx.json({ got: await ctx.jsonBody() }));
  if (!edge) app.post('/body', { body: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } }, (ctx: any) => ctx.json(ctx.body));
  const send = await open(t, app, edge);
  for (const q of c.reqs.slice(0, 8)) {
    const i = q.to % ends.length;
    const guarded = q.path === 'route' && c.own && q.to % 2 === 0;
    const bad = q.path === 'badjson' || (q.path === 'badbody' && edge);
    const post = bad || q.path === 'badbody';
    const method = post ? 'POST' : q.method;
    const path = q.path === 'missing' ? '/none' : bad ? '/json' : q.path === 'badbody' ? '/body' : `/${guarded ? 'r' : 'p'}${i}`;
    const r = await send(method, path, [...(q.origin ? [['Origin', 'https://ok.test'] as [string, string]] : []), ...(post ? [['Content-Type', 'application/json'] as [string, string]] : [])], post ? (bad ? '{bad' : '{}') : undefined);
    if (!r) { fail('exposure: no answer', { method, path }); continue; }
    const about = { app: c.app, csp: c.csp, order: c.order, extra: c.extra, method, path, end: ends[i], status: r.status, headers: r.headers };
    const want: Array<[string, string]> = [
      ['x-content-type-options', 'nosniff'], ['referrer-policy', 'strict-origin-when-cross-origin'], ['strict-transport-security', 'max-age=31536000; includeSubDomains'],
      ['x-frame-options', guarded && method === 'GET' ? 'SAMEORIGIN' : 'DENY'], ...(wantCsp ? [['content-security-policy', wantCsp] as [string, string]] : [])
    ];
    // A CORS preflight is answered by cors() itself when it comes first
    if (method === 'OPTIONS' && c.extra.includes('cors')) continue;
    for (const [name, value] of want) {
      const got = r.headers.filter(([k]) => k === name).map(([, v]) => v);
      if (name === 'x-frame-options' && guarded && got.length === 1 && ['DENY', 'SAMEORIGIN'].includes(got[0]!) && method !== 'GET') continue;
      if (got.length !== 1 || got[0] !== value) fail(`exposure: ${got.length === 0 ? 'a security header is missing' : got.length > 1 ? 'a security header is sent twice' : 'a security header has another value'} (${c.app})`, { ...about, name, got, value });
    }
    if (r.headers.some(([k]) => k === 'x-powered-by')) fail('exposure: X-Powered-By is sent', about);
    seen.push(`headers:${c.app}:${ends[i]}:${q.path}:${method}:${r.status}`);
  }
  return seen;
};

// ---- the log

/** The colours that the pretty format uses. */
const COLOURS = /\x1b\[(?:0|1|3[23]|90|38;5;\d+)m/g;
const runLog = async (c: LogCase, t: Target): Promise<string[]> => {
  env(t, 'production');
  const { M, app } = await appOf(t, false);
  const lines: string[] = [];
  const entries: any[] = [];
  const onLog = (e: any) => { entries.push(e); };
  app.trustProxy(true);
  if (c.how === 'pretty') app.useLog(true);
  if (c.how === 'json') app.useLog({ format: 'json' });
  if (c.how === 'sink') app.useLog({ onLog });
  if (c.how === 'mw') app.use(M.logger());
  if (c.how === 'mwjson') app.use(M.logger({ format: 'json' }));
  if (c.how === 'mwsink') app.use(M.logger({ onLog }));
  app.get('/l/*', (ctx: any) => { if (ctx.req.headers.get('x-throw')) throw new Error('x'); return ctx.text('x'); });
  const send = await open(t, app, false);
  const before = console.log;
  t.cleanup(() => { console.log = before; });
  console.log = (...a: unknown[]) => { lines.push(a.map(String).join(' ')); };
  const seen: string[] = [];
  for (const g of c.gets.slice(0, 6)) {
    lines.length = 0; entries.length = 0;
    const path = `/l/${oneLine(g.path).replace(/[?#]/g, '')}`;
    const r = await send('GET', `${path}?token=${HIDDEN}${oneLine(g.query)}`, [['X-Request-Id', headerSafe(g.id) || 'a'], ['X-Forwarded-For', headerSafe(g.id) || 'a'], ...(g.fails ? [['X-Throw', '1'] as [string, string]] : [])]);
    if (!r) fail('exposure: no answer', { path });
    const about = { how: c.how, path, id: g.id, status: r!.status, lines, entries };
    const all = [...lines, ...entries.map((e) => JSON.stringify(e))];
    if (all.some((l) => l.includes(HIDDEN))) fail(`exposure: the log shows the query string (${c.how})`, about);
    if (all.length > 1) fail(`exposure: one request makes more than one log line (${c.how})`, about);
    for (const l of lines) if (/[\0-\x1f\x7f-\x9f\u2028\u2029]/.test(c.how === 'pretty' ? l.replace(COLOURS, '') : l)) fail(`exposure: control characters in the log (${c.how})`, about);
    if (c.how === 'json' || c.how === 'mwjson') for (const l of lines) { try { if (JSON.parse(l).method !== 'GET') throw 0; } catch { fail(`exposure: a log line is not the JSON of the request (${c.how})`, about); } }
    seen.push(`log:${c.how}:${r!.status}:${all.length}`);
  }
  return seen;
};

// ---- Set-Cookie, as RFC 6265 section 5.2 reads it

const runSetCookie = async (c: CookieCase, t: Target): Promise<string[]> => {
  const edge = c.app === 'edge';
  const { app } = await appOf(t, edge);
  let refused = false;
  const opts: any = { httpOnly: c.http, secure: c.secure };
  if (c.path !== null) opts.path = c.path;
  if (c.domain !== null) opts.domain = c.domain;
  if (c.sameSite !== null) opts.sameSite = c.sameSite;
  if (c.maxAge !== null) opts.maxAge = c.maxAge;
  app.get('/x', (ctx: any) => {
    try { ctx.setCookie(c.name, c.value, opts); } catch { refused = true; }
    return c.via === 'json' ? ctx.json({}) : c.via === 'text' ? ctx.text('x') : new Response('x');
  });
  const r = await (await open(t, app, edge))('GET', '/x');
  if (!r) fail('exposure: no answer', { name: c.name });
  const about = { app: c.app, name: c.name, value: c.value, opts, headers: r!.headers };
  const lines = r!.headers.filter(([k]) => k === 'set-cookie').map(([, v]) => v);
  if (r!.status !== 200) fail(`exposure: a cookie that setCookie() took makes the reply fail (${c.app})`, about);
  if (refused) { if (lines.length > 0) fail(`exposure: a refused cookie is sent (${c.app})`, about); return [`cookie:${c.app}:refused`]; }
  if (lines.length !== 1) fail(`exposure: one cookie makes ${lines.length} Set-Cookie lines (${c.app})`, about);
  if (/[\0-\x08\x0a-\x1f\x7f]/.test(lines[0]!)) fail(`exposure: control characters in Set-Cookie (${c.app})`, about);
  const [pair, ...attrs] = lines[0]!.split(';');
  const eq = pair!.indexOf('=');
  let value = pair!.slice(eq + 1).trim();
  try { value = decodeURIComponent(value); } catch {}
  if (pair!.slice(0, eq).trim() !== c.name || value !== c.value.toWellFormed()) fail(`exposure: the browser reads another cookie than setCookie() was given (${c.app})`, about);
  const names = attrs.map((a) => a.split('=')[0]!.trim().toLowerCase()).sort();
  const want = ['path', 'samesite', ...(c.domain ? ['domain'] : []), ...(c.http ? ['httponly'] : []), ...(c.secure ? ['secure'] : []), ...(c.maxAge !== null && Number.isFinite(c.maxAge) ? ['max-age'] : [])].sort();
  if (names.join() !== want.join()) fail(`exposure: a cookie has other attributes than setCookie() was given (${c.app})`, { ...about, names, want });
  return [`cookie:${c.app}:${want.join()}`];
};

// ---- style attributes: a small reader of CSS declarations, after CSS Syntax Level 3 (strings, url(), escapes, blocks, comments)

const END: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
/** Splits the text of a style attribute at every `;` where a browser ends a declaration. */
const declarations = (s: string): string[] => {
  const out: string[] = [];
  const stack: string[] = [];
  let from = 0;
  let word = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\' && i + 1 < s.length && s[i + 1] !== '\n') {
      const hex = /^[0-9a-f]{1,6}/i.exec(s.slice(i + 1))?.[0];
      if (hex) { i += hex.length; if (/[ \t\n]/.test(s[i + 1] ?? '')) i++; const n = parseInt(hex, 16); word += n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\ufffd'; }
      else word += s[++i];
      continue;
    }
    if (c === '/' && s[i + 1] === '*') { const end = s.indexOf('*/', i + 2); i = end === -1 ? s.length : end + 1; word = ''; continue; }
    if (c === '"' || c === "'") {
      for (i++; i < s.length && s[i] !== c; i++) { if (s[i] === '\n') { i--; break; } if (s[i] === '\\') i++; }
      word = ''; continue;
    }
    if (c === '(' && word.toLowerCase() === 'url' && !/^[ \t\n]*["']/.test(s.slice(i + 1))) {
      for (i++; i < s.length && s[i] !== ')'; i++) if (s[i] === '\\') i++;
      word = ''; continue;
    }
    if (END[c]) stack.push(END[c]!);
    else if (c === stack[stack.length - 1]) stack.pop();
    else if (c === ';' && stack.length === 0) { out.push(s.slice(from, i)); from = i + 1; }
    word = /[\w\u0080-\uffff-]/.test(c) ? word + c : '';
  }
  if (s.slice(from).trim()) out.push(s.slice(from));
  return out;
};
const unescape = (s: string): string => s.replace(/&(lt|gt|quot|#39|amp);/g, (_, n) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", amp: '&' } as any)[n]);
const PLAIN_CSS = /^[\w #%.,+-]*$/;
const runStyle = async (c: StyleCase, t: Target): Promise<string[]> => {
  const X = await t.lib('jsx');
  const style: Record<string, string> = {};
  // CSS reads \r and \f as line breaks
  for (const p of c.props) if (!UNSAFE.has(p.prop)) style[p.prop] = p.css;
  style.zIndex = '7';
  const html = String(await X.renderToString(X.jsx('p', { style })));
  const m = /^<p style="([^"]*)"><\/p>$/.exec(html);
  if (!m) return fail('exposure: a style value leaves its attribute', { style, html });
  const got = declarations(unescape(m[1]!).replace(/\r\n?|\f/g, '\n'));
  const given = Object.entries(style).map(([k, v]) => `${k.startsWith('--') ? k : k.replace(/[A-Z]/g, (x) => `-${x.toLowerCase()}`)}:${v}`.replace(/\r\n?|\f/g, '\n'));
  let at = 0;
  for (const d of got) { while (at < given.length && given[at] !== d) at++; if (at++ >= given.length) fail('exposure: a style value adds or changes another declaration', { style, html, got }); }
  if (got[got.length - 1] !== 'z-index:7') fail('exposure: a style value hides the declaration after it', { style, html, got });
  for (const [k, v] of Object.entries(style)) if (/^[a-z][a-zA-Z]*$/.test(k) && PLAIN_CSS.test(v) && !html.includes(v)) fail('exposure: a harmless style value is dropped', { style, html });
  return [`style:${got.length}:${given.length}`];
};
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype', '']);

const CSS_BITS = ['red', '1px', 'url(', 'URL(', 'u\\72l(', '(', ')', '[', ']', '{', '}', '"', "'", '\\', ';', ':', ' ', ',', '/*', '*/', 'x:1', 'position:fixed', '\n', '\f', 'var(--x, ', 'calc(', '<', '&quot;', 'data:image/png;base64,AA', '!important', 'a', '\\)', '\\"'];
const css = (r: Rng): string => Array.from({ length: r.int(0, 9) }, () => r.pick(CSS_BITS)).join('');
const cookieText = (r: Rng): string => r.pick(['sid', 'sid', '__Host-sid', '']) + (r.bool(0.6) ? r.pick(['', '', ';', '=', ',', ' ', '\u00a0', '\t', '\r\n', '\n', '\x0b', '\x7f', '"', 'ລ', '; Domain=evil.test', '; Path=/', '__proto__']) : text(r, 5));

const area: Area<Case> = {
  id: 17, name: 'exposure', title: 'Errors, logs, Set-Cookie, styles and security headers give away or let in nothing', engines: ['bun', 'http', 'uws'],
  free: ['path', 'query', 'id', 'name', 'value', 'domain', 'css', 'prop', 'to', 'maxAge'],
  seeds: [
    ...PLACES.map((place): Case => ({ kind: 'error', app: 'bare', env: 'production', headers: false, throws: SHAPES.slice(0, 6).map((shape) => ({ place, shape })) })),
    ...PLACES.map((place): Case => ({ kind: 'error', app: 'edge', env: 'unset', headers: true, throws: SHAPES.slice(6).map((shape) => ({ place, shape })).slice(0, 6) })),
    ...(['bare', 'edge'] as const).flatMap((app) => [0, 6].map((from): Case => ({ kind: 'headers', app, csp: 'api', own: true, order: 'first', extra: [], ends: ENDS.slice(from, from + 7) as End[], reqs: [...Array.from({ length: 7 }, (_, to) => ({ method: 'GET', to, path: 'route' as const, origin: false })), { method: 'GET', to: 0, path: 'missing', origin: false }] }))),
    ...(['bare', 'edge'] as const).map((app): Case => ({ kind: 'headers', app, csp: 'none', own: false, order: 'last', extra: ['cors'], ends: ['static'], reqs: [{ method: 'GET', to: 0, path: 'badjson', origin: true }, { method: 'GET', to: 0, path: 'badbody', origin: true }, { method: 'HEAD', to: 0, path: 'route', origin: false }, { method: 'DELETE', to: 0, path: 'route', origin: false }] })),
    ...(['pretty', 'json', 'sink', 'mw', 'mwjson', 'mwsink'] as const).map((how): Case => ({ kind: 'log', how, gets: [{ path: 'a', query: '', id: 'a\x9bb', fails: false }, { path: '%1b%0ax', query: '&b=1', id: 'a"b', fails: true }] })),
    ...(['bare', 'edge'] as const).flatMap((app) => ['sid', '\u00a0__Host-sid', 'a,b', 'a\x0bb', 'ກ'].map((name): Case => ({ kind: 'setcookie', app, name, value: 'ລາວ; x=1', path: '/', domain: 'a.test, evil=1', sameSite: 'Lax', maxAge: 5, http: true, secure: false, via: 'json' }))),
    { kind: 'style', props: [{ prop: 'color', css: 'red;position:fixed' }] },
    { kind: 'style', props: [{ prop: 'background', css: 'url(x"y);color:red;")' }, { prop: 'color', css: 'red' }] },
    { kind: 'style', props: [{ prop: 'color:red;x', css: '1' }, { prop: '--a', css: '"a;b"' }] }
  ],
  gen(r) {
    const app = r.bool(0.75) ? 'bare' : 'edge';
    switch (r.pick(['error', 'headers', 'log', 'setcookie', 'style', 'style'] as const)) {
      case 'error': return { kind: 'error', app, env: r.pick(['production', 'unset', 'test'] as const), headers: r.bool(), throws: Array.from({ length: r.int(1, 4) }, () => ({ place: r.pick(PLACES), shape: r.pick(SHAPES) })) };
      case 'headers': return {
        kind: 'headers', app, csp: r.pick(['none', 'api', 'own'] as const), own: r.bool(), order: r.pick(['first', 'last'] as const),
        extra: [...new Set(Array.from({ length: r.int(0, 3) }, () => r.pick(['cors', 'compress', 'etag', 'timeout', 'logger'] as const)))],
        ends: Array.from({ length: r.int(1, 4) }, () => r.pick(ENDS)),
        reqs: Array.from({ length: r.int(1, 6) }, () => ({ method: r.pick(['GET', 'GET', 'HEAD', 'POST', 'DELETE', 'OPTIONS']), to: r.int(0, 7), path: r.pick(['route', 'route', 'missing', 'badjson', 'badbody'] as const), origin: r.bool() }))
      };
      case 'log': return { kind: 'log', how: r.pick(['pretty', 'json', 'sink', 'mw', 'mwjson', 'mwsink'] as const), gets: Array.from({ length: r.int(1, 4) }, () => ({ path: text(r), query: text(r), id: text(r), fails: r.bool(0.3) })) };
      case 'setcookie': return {
        kind: 'setcookie', app, name: cookieText(r), value: text(r), path: r.pick([null, '/', '/a b', '/;x', '/ລາວ'.slice(0, 1) + text(r, 4)]), domain: r.pick([null, 'a.test', '.a.test', `a.test${text(r, 4)}`]),
        sameSite: r.pick([null, 'Lax', 'Strict', 'None', 'Lax; Domain=evil.test']), maxAge: r.pick([null, 0, 60, 1.5, -1]), http: r.bool(0.8), secure: r.bool(), via: r.pick(['json', 'text', 'response'] as const)
      };
      default: return { kind: 'style', props: Array.from({ length: r.int(1, 3) }, () => ({ prop: r.bool(0.8) ? r.pick(['color', 'background', '--x', 'WebkitMask', 'fontSize']) : text(r, 6), css: r.bool(0.8) ? css(r) : text(r) })) };
    }
  },
  run(c, t) {
    switch (c.kind) {
      case 'error': return runError(c, t);
      case 'headers': return runHeaders(c, t);
      case 'log': return runLog(c, t);
      case 'setcookie': return runSetCookie(c, t);
      default: return runStyle(c, t);
    }
  }
};
export default area;
