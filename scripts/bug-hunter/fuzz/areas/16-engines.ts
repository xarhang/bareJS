/**
 * Differential test of routing and app structure: the same app and the same request must get the same answer from the compiled
 * `app.fetch()`, the interpreted one (no `new Function`), the real server of this run and `BareEdge`. Also the client against a real app.
 */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area } from '../core.ts';
import { exchange, rawRequest } from '../net.ts';

type Place = 'root' | 'group' | 'sub' | 'nested' | 'useprefix' | 'groupmw';
interface Route { place: Place; pattern: string; verb: string; mws: string[]; end: string; schema: string; late: boolean }
interface Req { method: string; path: string; query: string; headers: Array<{ name: string; value: string }>; body: string }
interface AppCase { kind: 'app'; prod: boolean; prefix: string; features: string[]; routes: Route[]; reqs: Req[] }
interface CallCase { kind: 'client'; net: boolean; calls: Array<{ how: 'path' | 'dollar' | 'proxy' | 'call'; verb: string; segs: string[]; pairs: Array<{ k: string; v: string }>; text: string; status: number }> }
type Spec = { t: string; s: string; list: Spec[] };
interface ValueCase { kind: 'value'; via: 'direct' | 'json' | 'sse'; values: Spec[] }
interface SseCase { kind: 'sse'; frames: Array<{ text: string; json: boolean }>; crlf: boolean; closed: boolean; cuts: number[] }
interface WsCase { kind: 'ws'; id: string; q: string; send: Array<{ text: string; json: boolean }>; deny: boolean }
type Case = AppCase | CallCase | ValueCase | SseCase | WsCase;

const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];
const say = (id: string, ctx: any, more: any = {}) => ({ id, params: { ...ctx.params }, ...more });
/** `edge: false` marks what `BareEdge` does not have, or documents in another way. */
const ENDS: Record<string, { edge?: false; make: (id: string) => any }> = {
  echo: { make: (id) => (ctx: any) => ctx.json(say(id, ctx, { q: { ...ctx.query } })) },
  object: { make: (id) => (ctx: any) => say(id, ctx) },
  late: { make: (id) => async (ctx: any) => { await null; return ctx.json(say(id, ctx, { q: { ...ctx.query } })); } },
  wait: { make: (id) => async (ctx: any) => { await sleep(1); return ctx.json(say(id, ctx, { h: ctx.req.headers.get('x-a') })); } },
  text: { make: (id) => (ctx: any) => ctx.text(`${id} ${ctx.params.id} ${ctx.query.a}`) },
  zero: { make: () => () => 'static' },
  zerojson: { make: (id) => () => ({ id }) },
  zeroasync: { make: (id) => async () => ({ id }) },
  zerothrow: { make: () => () => { throw Object.assign(new Error('nope'), { status: 409 }); } },
  zeroresponse: { make: (id) => () => new Response(id, { status: 202, headers: { 'x-own': id } }) },
  headers: { make: (id) => (ctx: any) => ctx.json({ id, a: ctx.req.headers.get('x-a'), b: ctx.req.headers.get('x-b'), n: [...ctx.req.headers.keys()].filter((k: string) => k.startsWith('x-')).sort() }) },
  cookies: { make: (id) => (ctx: any) => ctx.json({ id, c: { ...ctx.cookies } }) },
  url: { make: (id) => (ctx: any) => ctx.json({ id, u: ctx.req.url.replace(/^\w+:\/\/[^/]+/, '') }) },
  store: { make: (id) => (ctx: any) => ctx.json({ id, mw: ctx.get('mw'), d: ctx.derived }) },
  status: { make: (id) => (ctx: any) => ctx.status(418).setHeader('x-own', id).json({ id }) },
  nocontent: { make: () => (ctx: any) => ctx.status(204).json({ a: 1 }) },
  redirect: { make: () => (ctx: any) => ctx.redirect('/x?y=1', 307) },
  cookie: { make: (id) => (ctx: any) => { ctx.setCookie('a', id).setCookie('b', '2'); return ctx.text(id); } },
  throw: { make: () => () => { throw new Error('boom'); } },
  ctxthrow: { make: () => (ctx: any) => { ctx.setHeader('x-own', '1'); throw Object.assign(new Error('nope'), { status: 404 }); } },
  reject: { make: () => async (ctx: any) => { await null; throw Object.assign(new Error(ctx.query.a ?? 'nope'), { status: 422 }); } },
  problem: { make: () => (ctx: any) => ctx.problem(422, 'no') },
  gen: { make: (id) => async function* () { yield id; yield { a: 1 }; } },
  body: { make: (id) => async (ctx: any) => ctx.json({ id, b: await ctx.req.text() }) },
  json: { make: (id) => async (ctx: any) => ctx.json({ id, b: await ctx.jsonBody() }) },
  queryall: { edge: false, make: (id) => (ctx: any) => ctx.json({ id, a: ctx.queryAll }) },
  nul: { edge: false, make: () => () => null },
  undef: { edge: false, make: () => (ctx: any) => { void ctx.query; } }
};
const MWS: Record<string, any> = {
  pass: (_: any, next: any) => next(),
  async: async (_: any, next: any) => { await null; return next(); },
  header: (ctx: any, next: any) => { ctx.setHeader('x-mw', `${ctx.params.id}`.replace(/[^\w]/g, '')); return next(); },
  append: (ctx: any, next: any) => { ctx.setHeader('vary', 'Origin'); ctx.setCookie('m', '1'); return next(); },
  set: (ctx: any, next: any) => { ctx.set('mw', [...(ctx.get('mw') ?? []), 1]); return next(); },
  stop: (ctx: any, next: any) => (ctx.req.headers.get('x-a') === 'stop' ? new Response('stopped', { status: 403 }) : next()),
  stopjson: (ctx: any, next: any) => (ctx.query.a === 'stop' ? ctx.status(401).json({ no: 1 }) : next()),
  stoplate: async (ctx: any, next: any) => { await null; return ctx.query.a === 'stop' ? ctx.status(401).json({ no: 2 }) : next(); },
  throw: (ctx: any, next: any) => { if (ctx.req.headers.get('x-a') === 'throw') throw Object.assign(new Error('mw'), { status: 400 }); return next(); }
};
const obj = (p: any, required: string[] = []) => ({ type: 'object', properties: p, required });
const SCHEMAS: Record<string, any> = {
  none: undefined,
  query: { query: obj({ a: { type: 'number' }, b: { type: 'string' } }, ['a']) },
  params: { params: obj({ id: { type: 'integer' } }) },
  headers: { headers: obj({ 'x-a': { type: 'string', minLength: 2 } }, ['x-a']) },
  body: { body: obj({ a: { type: 'number' } }, ['a']) },
  response: { response: obj({ id: { type: 'string' } }) }
};
const FEATURES = ['use', 'usestop', 'derive', 'macro', 'onrequest', 'onrequeststop', 'onresponse', 'onerror', 'onerrorjson', 'notfound', 'notfoundtext', 'notfoundlate', 'ws', 'pool', 'subhook', 'latehook'];
/** Not in `BareEdge` by design. */
const BARE_ONLY = ['derive', 'macro', 'ws'];

const build = (App: any, c: AppCase, edge: boolean): { app: any; late: () => void } => {
  const has = (f: string) => c.features.includes(f);
  const app = new App({ ...(c.prefix ? { prefix: c.prefix } : {}), ...(has('pool') ? { poolSize: 2 } : {}) });
  const reqOf = (x: any): Request => (edge ? x.req : x);
  if (has('use')) app.use(MWS.set, MWS.header);
  if (has('usestop')) app.use(MWS.stop);
  if (has('derive')) app.derive(async (ctx: any) => ({ derived: ctx.query.a ?? 'none' }));
  if (has('macro')) app.macro({ need: { beforeHandle: (ctx: any, v: any) => (ctx.query.a === 'macro' ? new Response(`macro ${v}`, { status: 402 }) : undefined) }, add: { resolve: () => ({ derived: 'macro' }) } });
  if (has('onrequest')) app.onRequest(() => {});
  if (has('onrequeststop')) app.onRequest((x: any) => (reqOf(x).headers.get('x-b') === 'stop' ? new Response('hook', { status: 429 }) : undefined));
  if (has('onresponse')) app.onResponse((_x: any, res: Response) => { try { res.headers.set('x-hook', '1'); } catch {} });
  if (has('onerror')) app.onError((e: any, ctx: any) => ctx.status(e.status ?? 503).text(`E:${e.message}`));
  if (has('onerrorjson')) app.onError((e: any) => ({ error: e.message }));
  if (has('notfound')) app.setNotFound(() => ({ status: 404, custom: 1 }));
  if (has('notfoundtext')) app.setNotFound((ctx: any) => { ctx.setHeader('x-own', 'nf'); return 'none here'; });
  if (has('notfoundlate')) app.setNotFound(async (ctx: any) => { await null; return ctx.status(410).json({ gone: 1 }); });
  if (has('ws')) app.ws('/ws/:id', { message() {} });
  const add = (r: Route, i: number) => {
    const id = `R${i}`;
    const end = (ENDS[r.end] ?? ENDS.echo!).make(id);
    const mws = r.mws.map((m) => MWS[m] ?? MWS.pass);
    const schema = !edge && SCHEMAS[r.schema];
    const macro = has('macro') && i % 2 === 0 ? [{ need: id, add: true }] : [];
    const verb = r.verb.toLowerCase();
    const on = (to: any, more: any[] = []) => to[verb](r.pattern, ...more, ...mws, ...(schema ? [schema] : []), ...(to === app ? macro : []), end);
    if (r.place === 'group') app.group('/g', (g: any) => { on(g); });
    else if (r.place === 'groupmw') app.group('/g', MWS.set, MWS.stop, (g: any) => { on(g); });
    else if (r.place === 'sub' || r.place === 'nested') {
      const sub = new App();
      sub.use(MWS.set);
      if (has('subhook')) sub.onRequest((x: any) => (reqOf(x).headers.get('x-b') === 'stop' ? new Response('sub hook', { status: 401 }) : undefined));
      on(sub);
      if (r.place === 'sub') app.route('/s', sub);
      else { const mid = new App(); mid.use(MWS.header); mid.route('/:id', sub); app.route('/n', mid); }
    } else if (r.place === 'useprefix' && !edge) { const sub = new App(); on(sub); app.use('/u', MWS.pass, sub); }
    else if (r.place === 'useprefix') { const sub = new App(); sub.use(MWS.pass); on(sub); app.route('/u', sub); }
    else on(app);
  };
  c.routes.forEach((r, i) => { if (!r.late) add(r, i); });
  return { app, late: () => {
    c.routes.forEach((r, i) => { if (r.late) add(r, i); });
    if (has('latehook')) app.onRequest((x: any) => (reqOf(x).headers.get('x-b') === 'stop' ? new Response('late hook', { status: 429 }) : undefined));
  } };
};

interface Answer { status: number; body: string; headers: Record<string, string> }
const WATCHED = ['content-type', 'location', 'x-own', 'x-mw', 'x-hook', 'vary', 'set-cookie'];
/** Without what is allowed to differ: the development hint and stack, the case and the default charset of a type. */
const tidy = (status: number, body: Buffer, headers: Array<[string, string]>, method: string): Answer => {
  const out: Record<string, string> = {};
  for (const k of WATCHED) {
    const v = headers.filter(([n]) => n.toLowerCase() === k).map(([, x]) => x);
    if (v.length > 0) out[k] = v.join(' | ').toLowerCase().replace(/;\s*charset=utf-8/g, '').replace(/;\s+/g, ';');
  }
  let s = body.toString();
  if (/json/.test(out['content-type'] ?? '')) {
    try { const { hint, stack, ...rest } = JSON.parse(s); if (hint !== undefined || stack !== undefined) s = JSON.stringify(rest); } catch {}
  }
  // Without a body its type has no meaning
  if (method === 'HEAD' || [204, 205, 304].includes(status)) s = '';
  if (body.length === 0 && method !== 'HEAD') delete out['content-type'];
  return { status, body: s, headers: out };
};
const fromResponse = async (res: Response, method: string): Promise<Answer> => {
  if (!(res instanceof Response)) return { status: -1, body: `not a Response: ${String(res)}`, headers: {} };
  const list = [...res.headers].filter(([k]) => k !== 'set-cookie').concat(res.headers.getSetCookie().map((v): [string, string] => ['set-cookie', v]));
  return tidy(res.status, Buffer.from(await res.arrayBuffer()), list, method);
};

let noJit: any;
/** A second copy of the library that was told that `new Function` is forbidden, as on platforms with a strict policy. */
const interpreted = async (t: any): Promise<any> => {
  if (noJit) return noJit;
  const m = await import(`${t.root}/dist/${(globalThis as any).Bun ? 'index' : 'node'}.js?interpreted`);
  const real = globalThis.Function;
  try {
    (globalThis as any).Function = Object.assign(function () { throw new EvalError('blocked'); }, { prototype: real.prototype });
    new m.BareJS().get('/', () => 'x').compile();
  } finally { globalThis.Function = real; }
  return (noJit = m);
};

const appRun = async (c: AppCase, t: any): Promise<string[]> => {
  const env = process.env.NODE_ENV;
  t.cleanup(() => { if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env; });
  if (c.prod) process.env.NODE_ENV = 'production';
  const main = await t.lib();
  let apps: Array<{ name: string; app: any; late: () => void }>;
  try {
    apps = [{ name: 'fetch', ...build(main.BareJS, c, false) }, { name: 'interpreted', ...build((await interpreted(t)).BareJS, c, false) }, { name: 'server', ...build(main.BareJS, c, false) }];
  } catch (e: any) { return [`refused:${String(e?.message).slice(0, 30)}`]; }
  // `/:a?/:b?`: BareJS leaves params out from the right only, BareEdge in every combination
  const edgeOk = !c.routes.some((r) => /:[^/]*\?\/:[^/]*\?/.test(r.pattern)) && !c.features.some((f) => BARE_ONLY.includes(f)) && c.routes.every((r) => ENDS[r.end]?.edge !== false && (r.schema === 'none' || !SCHEMAS[r.schema]));
  if (edgeOk) apps.push({ name: 'edge', ...build((await t.lib('edge')).BareEdge, c, true) });
  const port = await t.serve(apps[2]!.app);
  const seen: string[] = [];
  for (const a of apps) a.late();
  for (const q of c.reqs) {
    let u: URL;
    // The canonical form, so that every engine gets the same bytes.
    try { u = new URL(`http://localhost/${q.path.toWellFormed().replace(/^\//, '').replace(/[#?\\]/g, encodeURIComponent)}`); u.search = q.query.toWellFormed(); } catch { continue; }
    const target = u.pathname + u.search;
    const headers = q.headers.map((h): [string, string] => [h.name, h.value.replace(/[^\x20-\x7e]/g, '').trim()])
      // Engines join or drop a second Content-Type, and none of them can be right
      .filter(([n], i) => n.toLowerCase() !== 'content-type' || q.headers.findIndex((h) => h.name.toLowerCase() === 'content-type') === i);
    const odd = !VERBS.includes(q.method);
    const hasBody = !['GET', 'HEAD', 'TRACE', 'CONNECT'].includes(q.method) && q.body !== '';
    const body = hasBody ? Buffer.from(q.body.toWellFormed()) : undefined;
    // `ctx.jsonBody()` of BareJS returns null for another type or for broken JSON, BareEdge parses every body and answers 400
    let typed = headers.some(([k, v]) => k === 'content-type' && v === 'application/json');
    try { JSON.parse(body?.toString() ?? '0'); } catch { typed = false; }
    const viaFetch = async (app: any): Promise<Answer> => {
      const h = new Headers();
      for (const [k, v] of headers) h.append(k, v);
      let req: Request;
      try { req = new Request(`http://localhost${target}`, { method: q.method, headers: h, body }); } catch { return { status: 0, body: '', headers: {} }; }
      let res: any;
      try { res = await app.fetch(req); } catch (e: any) { return { status: -1, body: `throws ${e?.message}`, headers: {} }; }
      return fromResponse(res, q.method);
    };
    const viaServer = async (): Promise<Answer> => {
      const x = await exchange(port, [rawRequest(q.method, target, headers, body)], [q.method], { ms: 2000 });
      const r = x.list[0];
      if (!r) return { status: x.closed ? -2 : -3, body: x.data.toString('latin1', 0, 200), headers: {} };
      if (!r.complete) return { status: -4, body: 'cut', headers: {} };
      return tidy(r.status, r.body, r.headers, q.method);
    };
    const base = await viaFetch(apps[0]!.app);
    if (base.status === -1) fail('engines: app.fetch() throws or returns no Response', { q, target, base });
    const end = /"id":"R(\d+)"/.exec(base.body)?.[1];
    seen.push(`app:${base.status}:${end ? c.routes[Number(end)]?.place + ':' + c.routes[Number(end)]?.end : '-'}:${q.method}:${c.prod}`);
    if (odd) {
      // Bun itself turns a method it does not know into GET
      if (t.engine === 'bun' && q.method === 'FOO') continue;
      // An engine may refuse an unknown method, but not hand it to a handler
      const got = await viaServer();
      if (got.status >= 200 && got.status < 300) fail('engines: an unknown method reaches a handler', { q, target, got });
      continue;
    }
    const hit = c.routes[Number(end)]?.end ?? '';
    const group = hit === 'body' || hit === 'json' ? 'body of the request' : base.status >= 400 ? 'error reply' : hit.startsWith('zero') ? 'handler without ctx' : hit ? 'params, query, headers' : 'other reply';
    // Bun and the URL standard replace `%zz` with U+FFFD, BareJS keeps it
    let broken = false;
    try { decodeURIComponent(target); } catch { broken = true; }
    for (const a of apps.slice(1)) {
      // BareEdge collapses `//` in `ctx.req.url` (area 1 tests that), and its `use()` also runs for unknown paths
      if (a.name === 'edge' && c.routes.some((x) => x.end === 'json') && body && !typed) continue;
      if (a.name === 'edge' && hit === 'url' && target.includes('//')) continue;
      if (a.name === 'edge' && (base.status === 404 || base.status === 410) && c.features.some((f) => f === 'use' || f === 'usestop')) continue;
      const got = a.name === 'server' ? await viaServer() : await viaFetch(a.app);
      const name = a.name === 'server' ? `the ${t.engine} server` : a.name === 'edge' ? 'BareEdge' : 'the interpreted app.fetch()';
      const detail = { method: q.method, target, headers, body: q.body, fetch: base, got, features: c.features, prefix: c.prefix, prod: c.prod };
      const what = q.method === 'HEAD' || q.method === 'OPTIONS' ? ` for ${q.method}` : '';
      if (got.status < 0) fail(`engines: no complete answer from ${name}`, detail);
      // The default error bodies of BareEdge have their own words, only the status counts
      const words = a.name === 'edge' && got.status >= 400 && base.status === got.status && /"(?:status|message)"/.test(base.body) && /"(?:status|message)"/.test(got.body);
      if (got.status !== base.status) fail(`engines: status differs in ${name}${what} (${group})`, detail);
      if (got.body !== base.body && !words && !(broken && a.name !== 'interpreted')) fail(`engines: body differs in ${name}${what} (${group})`, detail);
      for (const k of WATCHED) {
        // The server gives a bare `new Response('text')` its type, and HEAD may leave a type out
        if (k === 'content-type' && (words || (!base.headers[k] && got.headers[k] === 'text/plain') || (q.method === 'HEAD' && !got.headers[k]))) continue;
        if ((got.headers[k] ?? '') !== (base.headers[k] ?? '')) fail(`engines: header ${k} differs in ${name} (${group})`, detail);
      }
    }
    if (q.method === 'GET' && base.status < 400) {
      const h = new Headers();
      for (const [k, v] of headers) h.append(k, v);
      const head: Response = await apps[0]!.app.fetch(new Request(`http://localhost${target}`, { method: 'HEAD', headers: h }));
      const explicit = c.routes.some((r) => r.verb === 'HEAD' || r.verb === 'ALL');
      if (!explicit && head.status !== base.status) fail('engines: HEAD has another status than GET', { target, get: base.status, head: head.status });
      if ((await head.arrayBuffer()).byteLength > 0) fail('engines: HEAD has a body', { target });
    }
  }
  return seen;
};

// ---- client
const SPECIAL = /^(?:get|post|put|patch|delete|subscribe|then|catch|finally|\$)$|^:/;
const clientRun = async (c: CallCase, t: any): Promise<string[]> => {
  const { BareJS, bareClient } = await t.lib();
  const app = new BareJS();
  let got: any;
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
    app[m]('/*', async (ctx: any) => {
      const u = new URL(ctx.req.url);
      got = { method: ctx.req.method, path: u.pathname, query: [...u.searchParams], body: ctx.req.method === 'GET' ? null : await ctx.req.text() };
      ctx.setHeader('connection', 'close');
      return ctx.status(Number(ctx.req.headers.get('x-status'))).json({ echo: ctx.req.headers.get('x-status') });
    });
  }
  const seen: string[] = [];
  const base = c.net ? `http://127.0.0.1:${await t.serve(app)}` : app;
  const api = bareClient(base, c.net ? { headers: { connection: 'close' } } : undefined);
  for (const q of c.calls) {
    const segs = q.segs.map((s) => s.toWellFormed());
    if (segs.length === 0 || !['get', 'post', 'put', 'patch', 'delete'].includes(q.verb.toLowerCase())) continue;
    const method = q.verb.toLowerCase();
    const status = Math.min(599, Math.max(200, q.status));
    const query = Object.fromEntries(q.pairs.map(({ k, v }) => [k.toWellFormed(), v.toWellFormed()]));
    const opts: any = { query, headers: { 'x-status': String(status) }, ...(method === 'get' ? {} : { body: { t: q.text.toWellFormed() } }) };
    got = undefined;
    let res: any;
    let threw: any;
    try {
      if (q.how === 'path') res = await api.safe[method](`/p/${segs.map((_, i) => `:s${i}`).join('/')}`, { ...opts, params: Object.fromEntries(segs.map((s, i) => [`s${i}`, s])) });
      else {
        let node = api.rpc.p;
        for (const s of segs) {
          if (q.how === 'proxy' && SPECIAL.test(s)) node = node.$(s);
          else node = q.how === 'proxy' ? node[s] : q.how === 'dollar' ? node.$(s) : node(s);
        }
        res = await node[method](opts);
      }
    } catch (e: any) { threw = e; }
    const bad = segs.some((s) => s === '' || s === '.' || s === '..');
    seen.push(`client:${q.how}:${threw !== undefined}:${status}:${c.net}`);
    const detail = { how: q.how, method, segs, query, got, threw: threw && String(threw), net: c.net };
    if (threw) {
      if (bad && /segment/.test(String(threw))) continue;
      // `fetch` itself cannot send some statuses back
      if (c.net && status === 407) continue;
      return fail('client: a call with ordinary values throws', detail);
    }
    if (!got) fail('client: the request did not arrive', detail);
    // An empty segment in `api.users['']` has no meaning in a path, and is not a param
    if (q.how === 'proxy' && segs.includes('')) continue;
    const arrived = got.path.split('/').slice(2).map((s: string) => { try { return decodeURIComponent(s); } catch { return s; } });
    if (JSON.stringify(arrived) !== JSON.stringify(segs)) fail(`client: a path segment does not arrive as it was given (${q.how === 'proxy' ? 'api.users[value]' : q.how})`, detail);
    if (got.method !== method.toUpperCase()) fail('client: another method arrives', detail);
    if (JSON.stringify(got.query.sort()) !== JSON.stringify(Object.entries(query).sort())) fail('client: query does not arrive as it was given', detail);
    if (method !== 'get' && got.body !== JSON.stringify({ t: q.text.toWellFormed() })) fail('client: body does not arrive as it was given', detail);
    const empty = [204, 205, 304].includes(status);
    const ok = status < 300;
    // `fetch()` of Deno drops the body of a redirect that has no Location
    const isDropped = c.net && t.engine === 'deno' && [301, 302, 303, 307, 308].includes(status);
    const want = empty || isDropped ? null : { echo: String(status) };
    if (res.ok !== ok || res.status !== status || JSON.stringify(ok ? res.data : res.error) !== JSON.stringify(want)) fail('client: result differs from the answer of the server', { ...detail, status, res: { ok: res.ok, status: res.status, data: res.data, error: res.error } });
  }
  return seen;
};

const REGEXPS = ['a', '^a+$', '[a-z]{2,5}', '\\d+', 'a|b', '(?:x)y?', '\\/x'];
const make = (s: Spec, depth = 0): any => {
  const kids = () => (depth > 8 ? [] : s.list.map((x) => make(x, depth + 1)));
  const n = [...s.s].reduce((a, ch) => (a * 31 + ch.codePointAt(0)!) % 1e12, 7);
  switch (s.t) {
    case 'number': return n / 7;
    case 'bool': return n % 2 === 0;
    case 'null': return null;
    case 'date': return new Date(n);
    case 'bigint': return BigInt(Math.floor(n)) * -123456789012345678901n;
    case 'regexp': return new RegExp(REGEXPS[n % REGEXPS.length]!, ['', 'g', 'iu'][n % 3]);
    case 'url': return new URL(`https://a.test/${encodeURIComponent(s.s.toWellFormed())}?q=1#h`);
    case 'map': return new Map(kids().map((v, i) => [i % 2 ? v : s.s + i, v]));
    case 'set': return new Set(kids());
    case 'array': return kids();
    case 'object': return Object.fromEntries(kids().map((v, i) => [i === 0 ? s.s : ['$bare', 'v', 'a', 'then'][i] ?? `k${i}`, v]));
    // Looks like the format of the transformer itself
    case 'tagged': return { $bare: ['date', 'map', 'escaped', 'bigint', s.s][n % 5], v: kids()[0] ?? '1' };
    default: return s.s;
  }
};
const FORBIDDEN = ['__proto__', 'constructor', 'prototype'];
/** A text for a value in which every type is different. */
const show = (v: any): string => {
  if (v === undefined) return 'undefined';
  if (typeof v === 'bigint') return `${v}n`;
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (v instanceof Date) return `Date(${v.getTime()})`;
  if (v instanceof RegExp) return `RegExp(${v})`;
  if (v instanceof URL) return `URL(${v.href})`;
  if (v instanceof Map) return `Map[${[...v].map(([k, x]) => `${show(k)}=>${show(x)}`)}]`;
  if (v instanceof Set) return `Set[${[...v].map(show)}]`;
  if (Array.isArray(v)) return `[${v.map(show)}]`;
  return `{${Object.keys(v).filter((k) => !FORBIDDEN.includes(k)).map((k) => `${JSON.stringify(k)}:${show(v[k])}`)}}`;
};
const valueRun = async (c: ValueCase, t: any): Promise<string[]> => {
  const { BareJS, bareClient, bareTransformer: tr } = await t.lib();
  const values = c.values.map((s) => make(s));
  let back: any[] = [];
  if (c.via === 'direct') back = values.map((v) => tr.deserialize(JSON.parse(JSON.stringify(tr.serialize(v)))));
  else {
    const app = new BareJS();
    app.post('/v', async (ctx: any) => tr.serialize(tr.deserialize(await ctx.jsonBody())));
    app.get('/s', (ctx: any) => ctx.sse((async function* () { for (const v of values) yield { data: tr.serialize({ v }) }; })()));
    const api = bareClient(app, { transformer: tr });
    if (c.via === 'json') for (const v of values) back.push((await api.post('/v', { body: { v } })).v);
    else for await (const x of await api.get('/s')) back.push(x?.v);
  }
  if (back.length !== values.length) fail(`transformer: values are lost (${c.via})`, { sent: values.map(show), got: back.map(show) });
  values.forEach((v, i) => { if (show(v) !== show(back[i])) fail(`transformer: value changes on the way (${c.via === 'direct' ? 'serialize and deserialize' : 'client and server'})`, { via: c.via, sent: show(v), got: show(back[i]) }); });
  return c.values.map((s) => `value:${c.via}:${s.t}:${s.list.map((x) => x.t).slice(0, 2)}`);
};

const sseRun = async (c: SseCase, t: any): Promise<string[]> => {
  const { bareClient } = await t.lib('client');
  const nl = c.crlf ? '\r\n' : '\n';
  // A line break inside a value starts a new `data:` line
  // Excluded: the TextDecoder of Deno drops a BOM in the middle of a stream, also without BareJS
  const textOf = (f: { text: string }) => ('Deno' in globalThis ? f.text.replaceAll('\ufeff', '') : f.text);
  const frames = c.frames.map((f) => (f.json ? { v: textOf(f) } : `t:${textOf(f)}`.toWellFormed().replace(/\r\n?/g, '\n')));
  const all = Buffer.from(frames.map((f, i) => `${i % 3 === 1 ? `: note${nl}event: x${nl}id: ${i}${nl}` : ''}${(typeof f === 'string' ? f : JSON.stringify(f)).split('\n').map((l) => `data: ${l}`).join(nl)}${i === frames.length - 1 && !c.closed ? '' : nl + nl}`).join(''));
  const parts: Buffer[] = [];
  let at = 0;
  for (let i = 0; at < all.length; i++) { const n = Math.max(1, (c.cuts.length > 0 ? c.cuts[i % c.cuts.length]! : all.length) % 5000); parts.push(all.subarray(at, at + n)); at += n; }
  const body = () => new ReadableStream({ start(k) { for (const p of parts) k.enqueue(new Uint8Array(p)); k.close(); } });
  const api = bareClient('http://x.test', { fetch: async () => new Response(body(), { headers: { 'content-type': 'text/event-stream' } }) });
  const got: any[] = [];
  for await (const x of await api.get('/s')) got.push(x);
  const norm = (x: any) => JSON.stringify(typeof x === 'string' ? x : { v: String(x?.v).toWellFormed() });
  if (got.length !== frames.length || got.some((g, i) => norm(g) !== norm(frames[i]))) fail('client: SSE frames change when the stream is split', { sent: frames, got, sizes: parts.map((p) => p.length).slice(0, 50) });
  return [`sse:${frames.length}:${parts.length > 1}:${c.crlf}:${c.closed}`];
};

const wsRun = async (c: WsCase, t: any): Promise<string[]> => {
  const { BareJS, bareClient } = await t.lib();
  const app = new BareJS();
  if (c.deny) app.use((ctx: any, next: any) => (ctx.query.q === 'deny' ? new Response('no', { status: 401 }) : next()));
  app.ws('/w/:id', { open(ws: any) { ws.send(JSON.stringify({ hello: ws.data.params.id })); }, message(ws: any, m: any) { ws.send(JSON.stringify({ got: String(m) })); } });
  const id = c.id.toWellFormed();
  const talk = (base: any): Promise<string[]> => new Promise((done) => {
    const log: string[] = [];
    let ws: any;
    try { ws = bareClient(base).ws('/w/:id', { params: { id }, query: { q: c.q.toWellFormed() } }); } catch (e: any) { done([`throws ${e.message}`]); return; }
    const timer = setTimeout(() => { log.push('timeout'); done(log); }, 2000);
    const end = () => { clearTimeout(timer); done([...log]); try { ws.close(); } catch {} };
    ws.onMessage((m: any) => { log.push(JSON.stringify(m)); if (log.length === c.send.length + 1) end(); });
    ws.onClose(() => { log.push('closed'); end(); });
    ws.onOpen(() => { for (const x of c.send) ws.send(x.json ? { t: x.text } : x.text.toWellFormed()); });
  });
  const memory = await talk(app);
  const net = await talk(`http://127.0.0.1:${await t.serve(app)}`);
  const want = [{ hello: id }, ...c.send.map((x) => ({ got: x.json ? JSON.stringify({ t: x.text }) : x.text.toWellFormed() }))].map((x) => JSON.stringify(x));
  const bad = ['', '.', '..'].includes(id);
  const refused = c.deny && c.q === 'deny';
  for (const [name, log] of [['in memory', memory], ['network', net]] as const) {
    if (bad ? !log[0]?.startsWith('throws') : refused ? log[0] !== 'closed' : JSON.stringify(log) !== JSON.stringify(want)) fail(`client: WebSocket messages differ (${name})`, { id, q: c.q, want: refused ? 'closed' : want, log });
  }
  return [`ws:${bad}:${refused}:${c.send.length}`];
};

const PIECES = ['a', 'b', 'users', ':id', ':id', ':name', ':n{[0-9]+}', ':n{[^.]+}', ':id?', ':n{\\d+}?', '*', 'a-b', 'x.y', 'v1:run', 'constructor', '__proto__', 'A', '%20', 'ws', 'g', 'toString', ':r{.*}', ':y{a.*}', "it's"];
const VALUES = ['7', 'a', 'b', 'users', 'x.y', '%2f', 'a%2Fb', '%20', '%', '%zz', '%E0%A4', 'ລາວ', '😀', 'constructor', '__proto__', '', 'a b', '+', '%2e', '%252e', ':id', '*', 'v1:run', 'A', 'stop', '0', 'ws', 'toString', 'a;b', "'", '"', '%0A', 'a%0Ab', '%E2%80%A8', "it's"];
const QUERIES = ['', '', 'a=1', 'a=stop', 'a=macro', 'a', 'a=', '=1', '&&', 'a=1&a=2', 'a=%zz', 'a=%20+', 'a[]=1&a[]=2', '__proto__=1', 'constructor=1', 'a=1&b=%E0%A4', 'a==b', 'a=1;b=2', '%61=9', 'a=ລາວ', 'b=x', '?a=1', 'a=1e3', 'a=0x10', `a=${'x'.repeat(1000)}`];
const HEADERS = [{ name: 'x-a', value: '1' }, { name: 'x-a', value: 'stop' }, { name: 'x-a', value: 'throw' }, { name: 'x-b', value: 'stop' }, { name: 'X-A', value: '' }, { name: 'x-b', value: 'a, b' }, { name: 'cookie', value: 'a=1; b=%20; c' }, { name: 'content-type', value: 'application/json' }, { name: 'x-b', value: 'y'.repeat(600) }, { name: 'accept', value: '*/*' }];
const PLACES: Place[] = ['root', 'root', 'root', 'group', 'sub', 'nested', 'useprefix', 'groupmw'];
const AT: Record<Place, string> = { root: '', group: '/g', groupmw: '/g', sub: '/s', nested: '/n/7', useprefix: '/u' };
const fill = (r: Rng, pattern: string): string => pattern.split('/').map((s) => (s === '*' ? r.pick(['', 'x', 'x/y', 'a%2Fb/c', 'x//y', ...VALUES]) : s.startsWith(':') ? (s.endsWith('?') && r.bool(0.4) ? null : s.includes('{') && r.bool(0.6) ? '12' : r.pick(VALUES)) : s)).filter((s) => s !== null).join('/');
const route = (r: Rng): Route => ({ place: r.pick(PLACES), pattern: '/' + Array.from({ length: r.pick([0, 1, 1, 2, 2, 3]) }, () => r.pick(PIECES)).join('/').replace(/\*\/.*/, '*'), verb: r.pick(['GET', 'GET', 'GET', 'POST', 'PUT', 'DELETE', 'ALL', 'HEAD', 'OPTIONS', 'PATCH']), mws: Array.from({ length: r.pick([0, 0, 0, 1, 2]) }, () => r.pick(Object.keys(MWS))), end: r.pick(Object.keys(ENDS)), schema: r.bool(0.8) ? 'none' : r.pick(Object.keys(SCHEMAS)), late: r.bool(0.06) });
const spec = (r: Rng, depth = 0): Spec => ({ t: r.pick(['string', 'string', 'number', 'bool', 'null', 'date', 'bigint', 'regexp', 'url', ...(depth > 3 ? [] : ['map', 'set', 'array', 'object', 'object', 'tagged'])]), s: r.bool(0.7) ? text(r) : r.pick(['', '$bare', 'v', '__proto__', 'then', 'date']), list: depth > 3 ? [] : Array.from({ length: r.int(0, 3) }, () => spec(r, depth + 1)) });
const HOWS = ['path', 'dollar', 'proxy', 'call'] as const;
const plain = (end: string, o: Partial<Route> = {}): Route => ({ place: 'root', pattern: '/a/:id', verb: 'GET', mws: [], end, schema: 'none', late: false, ...o });
const get = (path: string, o: Partial<Req> = {}): Req => ({ method: 'GET', path, query: 'a=1', headers: [], body: '', ...o });

const area: Area<Case> = {
  id: 16, name: 'engines', title: 'The same app answers the same on every engine, and the client reads it back', engines: ['bun', 'http', 'uws'],
  free: ['path', 'query', 'value', 'body', 'segs', 'k', 'v', 'text', 's', 'cuts', 'id', 'q', 'status'],
  seeds: [
    ...Object.keys(ENDS).flatMap((end) => [false, true].map((prod): Case => ({ kind: 'app', prod, prefix: '', features: [], routes: [plain(end), plain(end, { verb: 'POST', pattern: '/p' })], reqs: [get('/a/7'), get('/a/7', { method: 'HEAD' }), get('/p', { method: 'POST', body: '{"a":1}', headers: [HEADERS[7]!] }), get('/none')] }))),
    ...FEATURES.map((f): Case => ({ kind: 'app', prod: false, prefix: '/api', features: [f], routes: [plain('store'), plain('throw', { pattern: '/t' }), plain('echo', { place: 'nested', mws: ['stop'] })], reqs: ['/api/a/7', '/api/t', '/api/n/7/a/8', '/none', '/a/7'].flatMap((p) => [get(p), get(p, { headers: [HEADERS[1]!, HEADERS[3]!], query: 'a=macro' })]) })),
    ...Object.keys(SCHEMAS).map((schema): Case => ({ kind: 'app', prod: true, prefix: '', features: [], routes: [plain('echo', { schema }), plain('json', { schema, verb: 'POST' })], reqs: [get('/a/7'), get('/a/x', { query: 'a=x' }), get('/a/7', { method: 'POST', body: '{"a":"x"}', headers: [HEADERS[7]!] })] })),
    { kind: 'app', prod: false, prefix: '', features: [], routes: PIECES.map((p, i) => plain('echo', { pattern: `/${p}/${i % 2 ? ':id' : p === '*' ? '' : 'a'}` })), reqs: VALUES.map((v) => get(`/${v}/a`)) },
    { kind: 'app', prod: false, prefix: '', features: [], routes: [plain('echo', { pattern: '/', verb: 'ALL' }), plain('echo', { pattern: '/x', late: true })], reqs: [...VERBS, 'TRACE', 'PROPFIND', 'QUERY', 'FOO'].map((method) => get('/', { method })).concat(get('/x')) },
    { kind: 'app', prod: false, prefix: '', features: [], routes: [plain('nocontent', { pattern: '/a/b', verb: 'HEAD', mws: ['stop'] }), plain('echo')], reqs: [get('/a/b', { method: 'HEAD', headers: [HEADERS[1]!] })] },
    ...[false, true].map((net): Case => ({ kind: 'client', net, calls: HOWS.flatMap((how) => ['7', '../admin', '..', '.', '', 'a/b', 'a?b#c', '%2e%2e', 'ລາວ', '\t.\t.'].map((s) => ({ how, verb: 'get', segs: ['u', s, 'z'], pairs: [{ k: 'a', v: '&=' }], text: '', status: 200 }))) })),
    { kind: 'client', net: true, calls: [200, 201, 204, 304, 400, 404, 500].map((status) => ({ how: 'path' as const, verb: 'post', segs: ['x'], pairs: [], text: '\u2028', status })) },
    ...(['direct', 'json', 'sse'] as const).map((via): Case => ({ kind: 'value', via, values: ['string', 'number', 'bool', 'null', 'date', 'bigint', 'regexp', 'url', 'map', 'set', 'array', 'object', 'tagged'].map((t) => ({ t, s: '$bare', list: [{ t: 'date', s: 'x', list: [] }, { t: 'string', s: 'y', list: [] }, { t: 'map', s: '', list: [{ t: 'bigint', s: 'z', list: [] }] }] })) })),
    { kind: 'sse', frames: [{ text: 'a', json: true }, { text: 'b\nc', json: false }, { text: '😀ລາວ', json: true }], crlf: true, closed: true, cuts: [1] },
    { kind: 'ws', id: 'a/b', q: 'x', send: [{ text: 'hi', json: false }, { text: '{"a":1}', json: false }, { text: 'x', json: true }], deny: false },
    { kind: 'ws', id: '7', q: 'deny', send: [], deny: true }
  ],
  gen(r) {
    const kind = r.int(0, 19);
    if (kind === 0) return { kind: 'sse', frames: Array.from({ length: r.int(1, 5) }, () => ({ text: text(r, 20), json: r.bool() })), crlf: r.bool(), closed: r.bool(0.8), cuts: Array.from({ length: r.int(1, 4) }, () => r.pick([1, 2, 3, 7, 20])) };
    if (kind === 1) return { kind: 'ws', id: r.bool() ? '7' : text(r), q: r.pick(['', 'deny', 'x&y', text(r)]), send: Array.from({ length: r.int(0, 3) }, () => ({ text: text(r), json: r.bool() })), deny: r.bool(0.3) };
    if (kind <= 4) return { kind: 'client', net: r.bool(0.4), calls: Array.from({ length: r.int(1, 5) }, () => ({ how: r.pick(HOWS), verb: r.pick(['get', 'post', 'put', 'patch', 'delete']), segs: Array.from({ length: r.int(1, 3) }, () => (r.bool(0.3) ? r.pick(VALUES) : r.bool(0.3) ? r.pick(['.', '..', '']) + r.pick(['\t', '\n', '\r', '\0', ' ', '/', '\\', '%2e']) + r.pick(['.', '..', '', 'x']) : text(r))), pairs: Array.from({ length: r.int(0, 2) }, () => ({ k: text(r), v: text(r) })), text: text(r), status: r.pick([200, 200, 201, 204, 400, 404, 500]) })) };
    if (kind <= 6) return { kind: 'value', via: r.pick(['direct', 'json', 'sse'] as const), values: Array.from({ length: r.int(1, 3) }, () => spec(r)) };
    const routes = Array.from({ length: r.int(1, 7) }, () => route(r));
    const prefix = r.pick(['', '', '', '/api', '/v/:id']);
    const reqs = Array.from({ length: r.int(2, 9) }, () => {
      const x = r.pick(routes);
      let path = prefix.replace(':id', '5') + AT[x.place] + fill(r, x.pattern);
      if (r.bool(0.2)) path = r.pick([`${path}/`, path.replace('/', '//'), `${path}/extra`, path.toUpperCase(), path.slice(0, -1), `/${text(r)}`]);
      return { method: x.verb === 'ALL' || r.bool(0.25) ? r.pick([...VERBS, ...VERBS, 'TRACE', 'PROPFIND', 'FOO']) : x.verb, path, query: r.bool(0.9) ? r.pick(QUERIES) : text(r), headers: Array.from({ length: r.pick([0, 0, 1, 2, 3]) }, () => ({ ...r.pick(HEADERS) })), body: r.bool(0.6) ? r.pick(['', '{"a":1}', '{"a":"x"}', '{', 'null', '[]']) : text(r) };
    });
    return { kind: 'app', prod: r.bool(), prefix, features: r.bool(0.5) ? [] : Array.from({ length: r.int(1, 3) }, () => r.pick(FEATURES)), routes, reqs };
  },
  run: (c, t) => (c.kind === 'app' ? appRun(c, t) : c.kind === 'client' ? clientRun(c, t) : c.kind === 'value' ? valueRun(c, t) : c.kind === 'sse' ? sseRun(c, t) : wsRun(c, t))
};
export default area;
