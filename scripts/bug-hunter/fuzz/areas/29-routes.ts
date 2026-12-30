/** Trees of routers, the typed client, the docs, the health check and route schemas, on `BareJS` and `BareEdge`: each is compared with a small model of its own. */
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, Violation, type Area, type Target } from '../core.ts';
import { headerSafe } from '../net.ts';

type Side = 'main' | 'edge';
interface Rt { verb: string; at: string }
interface Node { how: 'group' | 'route' | 'use'; under: string; pre: string; mws: number; own: number; plug: string; pseed: number | null; rts: Rt[]; kids: Node[] }
type Rich = null | boolean | number | string | Rich[] | { [k: string]: any };
type Case =
  | { kind: 'tree'; side: Side; base: string; globals: number; tree: Node }
  | { kind: 'names'; side: Side; pars: Array<{ par: string; like: number; fixed: string }>; last: '' | '?' | 'none'; wrong: boolean }
  | { kind: 'client'; via: 'main' | 'edge' | 'client'; way: 'plain' | 'safe' | 'rpc' | 'treaty' | 'bareRpc'; call: 'get' | 'post' | 'put' | 'patch' | 'delete'; id: string; name: string; query: Array<[string, any]>; head: string; preset: string; send: Rich; transform: boolean; ownFetch: boolean; abort: 'no' | 'before' | 'while' | 'after'; code: number }
  | { kind: 'docs'; side: Side; from: 'app' | 'spec'; title: string; version: string; description: string; servers: Array<{ url: string; description: string }>; tags: Array<{ name: string; description: string }>; schemes: string[]; docAt: string; mount: string; docRts: Array<{ docVerb: string; path: string; summary: string; about: string; tag: string }>; hide: number[]; page: string }
  | { kind: 'health'; side: Side; path: string; readyPath: string; version: string; checks: Array<{ name: string; does: 'ok' | 'false' | 'throw' | 'reject' | 'late' | 'none' }>; timing: string }
  | { kind: 'schema'; engine: 'plain' | 'typebox' | 'zod'; parts: string[]; stripUnknown: boolean; a: string; b: string; more: boolean; reply: 'good' | 'more' | 'wrong' | 'other' | 'response'; map: boolean; maxBodySize: number; pad: number }
  | { kind: 'wscheck'; own: boolean; wsMsgs: string[] }
  | { kind: 'rpc'; side: Side; maxBatchSize: number; calls: Array<{ m: string; id: string | number | null; p: any }>; single: boolean };

const VERBS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];
const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const clean = (s: unknown): string => String(s).toWellFormed();
const join = (...parts: string[]): string => ('/' + parts.join('/')).replace(/\/+/g, '/').replace(/(.)\/$/, '$1');
const ascii = (s: string): string => headerSafe(clean(s)).replace(/[^\x20-\x7e]/g, '').trim();
const appOf = async (t: Target, side: Side) => { const M = await t.lib(side === 'edge' ? 'edge' : undefined); return { M, App: side === 'edge' ? M.BareEdge : M.BareJS }; };
const ask = (app: any, path: string, init: RequestInit = {}): Promise<Response> => Promise.resolve(app.fetch(new Request(`http://localhost${path}`, init)));

// ---- a tree of routers -------------------------------------------------------------------------------------------------
const runTree = async (c: Extract<Case, { kind: 'tree' }>, t: Target): Promise<string[]> => {
  const { M, App } = await appOf(t, c.side);
  const Router = c.side === 'edge' ? M.BareEdge : M.BareRouter;
  let n = 0;
  const mark = (tag: string) => (ctx: any, next: any) => { ctx.set('trail', [...(ctx.get('trail') ?? []), tag]); return next(); };
  const marks = (count: number) => Array.from({ length: count }, () => { const tag = `m${n++}`; return { tag, mw: mark(tag) }; });
  interface Want { method: string; path: string; trail: string[]; name: string }
  // Only `word`, `:word` and, at the end, `:word?`: what other marks mean is tested in area 1
  const name = (s: string) => join(...s.split('/').map((x, i, l) => { const w = x.replace(/\W/g, ''); return w && /^\/*:/.test(x) ? `:id${x.endsWith('?') && i === l.length - 1 ? '?' : ''}` : w; }));
  const known = new Map<object, Set<string>>();

  /** Puts the routes of `x` on the router `r`, and returns what the model expects of them, seen from `r`. */
  const fill = (x: Node, r: any, depth: number): Want[] => {
    const out: Want[] = [];
    const own = marks(x.own);
    for (const o of own) r.use(o.mw);
    const trail = own.map((o) => o.tag);
    for (const rt of x.rts) {
      const path = name(rt.at); const id = `r${n++}`;
      const h = (ctx: any) => { ctx.setHeader('x-trail', (ctx.get('trail') ?? []).join(',')); ctx.setHeader('x-route', id); return id; };
      const paths = path.endsWith('?') ? [join(path.slice(0, path.lastIndexOf('/'))), path.slice(0, -1)] : [path];
      const verb = rt.verb === 'ALL' ? 'all' : rt.verb.toLowerCase();
      r[verb](path, h);
      for (const method of rt.verb === 'ALL' ? VERBS : [rt.verb]) for (const p of paths) out.push({ method, path: p, trail, name: id });
    }
    if (depth < 4) for (const k of x.kids) for (const w of put(k, r, depth + 1)) out.push({ ...w, trail: [...trail, ...w.trail] });
    return out;
  };
  const put = (x: Node, parent: any, depth: number): Want[] => {
    const under = join(x.under.replace(/[^\w/-]/g, ''));
    const pre = join(x.pre.replace(/[^\w/-]/g, ''));
    const mws = marks(x.mws);
    const shift = (l: Want[], at: string, tags: string[]) => l.map((w) => ({ ...w, path: join(at, w.path), trail: [...tags, ...w.trail] }));
    if (x.how === 'group') {
      let inner: Want[] = [];
      parent.group(under, ...mws.map((m) => m.mw), (g: any) => { inner = fill(x, g, depth); });
      return shift(inner, under, mws.map((m) => m.tag));
    }
    // The router itself has the middleware for `route()`, which takes none
    const first = marks(x.how === 'route' ? x.mws : 0);
    let r: any;
    if (c.side === 'main') {
      r = new Router(pre, first.map((m) => m.mw));
      // A BareRouter and a BareJS app show both, as plugins read them
      if (r.prefix !== pre || r.groupMiddleware.length !== first.length) fail('routes: a router has another prefix or groupMiddleware than it was given', { pre, prefix: r.prefix, got: r.groupMiddleware.length, want: first.length });
    }
    else { r = new Router(); if (pre !== '/') r.basePath(pre); if (first.length) r.use(...first.map((m) => m.mw)); }
    if (c.side === 'main' && x.plug) { r.pluginName = x.plug; if (x.pseed !== null) r.pluginSeed = x.pseed; }
    const inner = shift(fill(x, r, depth), pre, first.map((m) => m.tag));
    if (x.how === 'route' || c.side === 'edge') parent.route(under, r); else parent.use(under, ...mws.map((m) => m.mw), r);
    if (c.side === 'main' && x.plug) {
      const set = known.get(parent) ?? known.set(parent, new Set()).get(parent)!;
      const key = `${x.plug} ${x.pseed}`;
      if (set.has(key)) return [];
      set.add(key);
    }
    return shift(inner, under, x.how === 'use' && c.side === 'main' ? mws.map((m) => m.tag) : []);
  };

  const app = new App();
  const base = join(c.base.replace(/[^\w/-]/g, ''));
  if (base !== '/') app.basePath(base);
  const globals = marks(c.globals);
  for (const g of globals) app.use(g.mw);
  const wanted = fill({ ...c.tree, own: 0 }, app, 0).map((w) => ({ ...w, path: join(base, w.path), trail: [...globals.map((g) => g.tag), ...w.trail] }));
  const line = (x: { method: string; path: string }) => `${x.method} ${x.path}`;
  const listed = app.listRoutes().map(line).sort();
  if (!same(listed, wanted.map(line).sort())) fail('routes: listRoutes() gives other routes than the app added', { got: listed.filter((x: string) => !wanted.some((w) => line(w) === x)), missing: wanted.map(line).filter((x) => !listed.includes(x)), side: c.side, counts: [listed.length, wanted.length] });
  const last = new Map(wanted.map((w) => [line(w), w]));
  const issues: string[] = app.findRouteIssues();
  const twice = issues.filter((i) => i.startsWith('Duplicate route')).length;
  if (twice !== wanted.length - last.size) fail('routes: findRouteIssues() counts another number of duplicates', { twice, expected: wanted.length - last.size, issues });
  if (issues.length !== twice) fail('routes: findRouteIssues() reports a conflict where all names are equal', issues);
  for (const w of [...last.values()].slice(0, 40)) {
    const url = w.path.replace(/:\w+/g, '~v');
    const r = await ask(app, url, { method: w.method });
    const got = { status: r.status, route: r.headers.get('x-route'), trail: r.headers.get('x-trail') };
    if (got.route !== w.name) fail('routes: another route answers', { want: w, got, side: c.side, duplicate: twice > 0 });
    if (got.trail !== w.trail.join(',')) fail('routes: the middleware of a route runs in another order, or not at all', { want: w, got, side: c.side });
    if (w.method === 'HEAD' && (await r.text()) !== '') fail('routes: a HEAD reply has a body', w);
    const others = VERBS.filter((v) => last.has(`${v} ${w.path}`));
    const miss = VERBS.find((v) => !others.includes(v));
    if (miss) {
      const hint = String(app.suggestRoute(miss, url) ?? '');
      if (!hint.includes('exists for') || !others.every((v) => hint.includes(v))) fail('routes: suggestRoute() does not name the methods of a path', { hint, others, url });
    }
    const typo = app.suggestRoute(w.method, `${url}x`);
    if (typo !== undefined && typeof typo !== 'string') fail('routes: suggestRoute() gives no text', { typo });
  }
  const none = await ask(app, '/zz'.repeat(30));
  if (none.status !== 404) fail('routes: a path without a route gets a reply', { status: none.status });
  return [`tree:${c.side}:${Math.min(wanted.length, 12)}:${twice > 0}:${base !== '/'}`];
};

// ---- the client --------------------------------------------------------------------------------------------------------
/** Turns the JSON of a case into values that JSON does not have. */
const enrich = (v: Rich, depth = 0): any => {
  if (Array.isArray(v)) return v.map((x) => enrich(x, depth + 1));
  if (!v || typeof v !== 'object') return typeof v === 'string' ? clean(v) : v;
  const s = String(v.v ?? '');
  if (v.t === 'date') return new Date(Math.abs(Number(v.v) || 0) % 8e14);
  if (v.t === 'big') return BigInt(s.replace(/\D/g, '').slice(0, 900) || 0);
  if (v.t === 'map') return new Map((Array.isArray(v.v) ? v.v : []).map((x: any, i: number) => [i, enrich(x, depth + 1)]));
  if (v.t === 'set') return new Set((Array.isArray(v.v) ? v.v : []).map((x: any) => enrich(x, depth + 1)));
  if (v.t === 'url') return new URL('http://x.test/');
  return Object.fromEntries(Object.entries(v).filter(([k]) => !UNSAFE.has(k)).map(([k, x]) => [clean(k), enrich(x, depth + 1)]));
};
/** One text for a value with its types, to compare what arrived. */
const show = (v: any): string => {
  if (v instanceof Date) return `Date(${v.getTime()})`;
  if (v instanceof Map) return `Map(${[...v].map(([k, x]) => `${show(k)}=>${show(x)}`)})`;
  if (v instanceof Set) return `Set(${[...v].map(show)})`;
  if (v instanceof URL) return `URL(${v.href})`;
  if (typeof v === 'bigint') return `${v}n`;
  if (Array.isArray(v)) return `[${v.map(show)}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${show(v[k])}`)}}`;
  return JSON.stringify(Object.is(v, -0) ? 0 : v) ?? 'undefined';
};
const plain = (v: any): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x)) ?? 'null'));

const runClient = async (c: Extract<Case, { kind: 'client' }>, t: Target): Promise<string[]> => {
  const lib = await t.lib(c.via === 'main' ? undefined : c.via);
  const { BareJS, bareTransformer } = await t.lib();
  let seen: any; let calls = 0;
  const app = new BareJS();
  const echo = async (ctx: any) => {
    const raw = ctx.req.method === 'GET' ? '' : await ctx.req.text();
    seen = { method: ctx.req.method, id: ctx.params.id, name: ctx.params.name, query: ctx.query, own: ctx.req.headers.get('x-own'), preset: ctx.req.headers.get('x-preset'), type: ctx.req.headers.get('content-type'), raw };
    if (c.abort === 'while') await sleep(15);
    let back: any = { none: true };
    if (raw) try { back = JSON.parse(raw); } catch { back = raw; }
    return Response.json(back, { status: c.code });
  };
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) app[m]('/users/:id/in/:name', echo);
  const value = enrich(c.send);
  const sent = c.transform ? value : plain(value);
  const [own, preset] = [ascii(c.head), ascii(c.preset)];
  const options: any = { headers: { 'x-preset': preset, 'x-own': 'preset' }, transformer: c.transform ? bareTransformer : undefined };
  // A fetch of the app stops by itself, so only its own fetch is tried with `while`
  if (c.ownFetch && c.abort !== 'while') options.fetch = async (url: any, init: any) => { calls++; init.signal?.throwIfAborted(); return app.fetch(new Request(url, init)); };
  const stop = new AbortController();
  const query = Object.fromEntries(c.query.filter(([k]) => !UNSAFE.has(k)).map(([k, v]) => [clean(k), v]));
  const request: any = { query, headers: { 'x-own': own }, body: c.call === 'get' ? undefined : sent, signal: c.abort === 'no' ? undefined : stop.signal };
  if (c.abort === 'before') stop.abort(new Error('stop'));
  if (c.abort === 'while') setTimeout(() => stop.abort(new Error('stop')), 3);
  const [id, name] = [clean(c.id), clean(c.name)];
  const illegal = [id, name].some((x) => x === '' || x === '.' || x === '..');
  let got: any; let error: any;
  try {
    if (c.way === 'bareRpc') got = await lib.bareRpc(app, options).users({ id }).in({ name })[c.call](request);
    else {
      const client = lib.bareClient(app, options);
      if (c.way === 'rpc') got = await client.rpc.users.$(id).in({ name })[c.call](request);
      else if (c.way === 'treaty') got = await client.treaty.users(id).in(name)[c.call](request);
      else if (c.way === 'safe') got = await client.safe[c.call]('/users/:id/in/:name', { ...request, params: { id, name } });
      else got = { data: await client[c.call]('/users/:id/in/:name', { ...request, params: { id, name } }), status: c.code, ok: true };
    }
  } catch (e) { error = e; }
  if (c.abort === 'after') stop.abort();
  if (illegal) {
    if (!error || seen) fail('client: a path parameter that changes the path is sent', { id, name, seen });
    return ['client:illegal'];
  }
  if (c.abort === 'before' || c.abort === 'while') {
    if (error?.message !== 'stop') fail('client: an aborted call does not end with the reason', { abort: c.abort, error: String(error), got: got?.status });
    if (c.abort === 'before' && seen) fail('client: a call that was aborted before it began is sent', {});
    await sleep(c.abort === 'while' ? 20 : 0);
    return [`client:${c.abort}`];
  }
  const bad = c.code >= 400;
  if (c.way === 'plain' && bad) {
    if (error?.status !== c.code) fail('client: an error status does not throw', { code: c.code, error: String(error) });
    got = { data: null, error: error.data, status: error.status, ok: false };
  } else if (error) fail('client: a good call fails', `${error.name}: ${error.message}\n${error.stack}`);
  if (got.status !== c.code || got.ok !== !bad) fail('client: another status arrives', { got: got.status, ok: got.ok, code: c.code });
  if (options.fetch && calls !== 1) fail('client: its own fetch is not used', { calls });
  const want = { method: c.call.toUpperCase(), id, name, own, preset };
  if (!same(want, { method: seen.method, id: seen.id, name: seen.name, own: seen.own ?? '', preset: seen.preset ?? '' })) fail('client: the server gets another call', { want, seen });
  const expected = Object.fromEntries(Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, clean(v)]));
  if (show(expected) !== show({ ...seen.query })) fail('client: the server gets another query', { expected, got: seen.query });
  const result = bad ? got.error : got.data;
  const full = c.call === 'get' ? { none: true } : typeof sent === 'string' ? undefined : sent;
  // A text is sent as it is, so it is only JSON by chance
  if (full !== undefined && show(result) !== show(c.transform ? full : plain(full))) fail('client: a value comes back changed', { got: show(result).slice(0, 300), want: show(full).slice(0, 300), raw: seen.raw.slice(0, 300) });
  return [`client:${c.via}:${c.way}:${c.transform}:${bad}`];
};

// ---- the docs ----------------------------------------------------------------------------------------------------------
const runDocs = async (c: Extract<Case, { kind: 'docs' }>, t: Target): Promise<string[]> => {
  const { M, App } = await appOf(t, c.side);
  const seg = (s: string) => join(s.replace(/[^\w/:-]/g, ''));
  const [at, mount] = [seg(c.docAt) === '/' ? '/docs' : seg(c.docAt).replace(/:/g, ''), seg(c.mount).replace(/:/g, '')];
  const routes = c.docRts.map((r) => ({ ...r, path: seg(r.path) })).filter((r, i, l) => l.findIndex((x) => x.path === r.path && x.docVerb === r.docVerb) === i && !/:(?:\/|$|:)|\w:/.test(r.path));
  const hidden = c.hide.map((i) => routes[Math.abs(i) % Math.max(1, routes.length)]?.path).filter((p): p is string => p !== undefined);
  const excludePaths = hidden.map((p, i) => (i % 2 ? p : `${p}/`));
  const text1 = (s: string) => clean(s) || undefined;
  const schemes = Object.fromEntries(c.schemes.map((s) => [s.replace(/\W/g, '') || 'key', { type: 'apiKey', name: 'x', in: 'header' }]));
  const options: any = {
    title: text1(c.title), version: text1(c.version), description: text1(c.description), servers: c.servers.map((s) => ({ url: clean(s.url), description: clean(s.description) })),
    tags: c.tags.map((s) => ({ name: clean(s.name), description: clean(s.description) })), securitySchemes: schemes, security: Object.keys(schemes).map((s) => ({ [s]: [] })), excludePaths
  };
  const given = JSON.stringify(options);
  let app = new App();
  for (const r of routes) app[r.docVerb.toLowerCase()](r.path, { detail: { summary: clean(r.summary), description: clean(r.about), tags: r.tag ? [clean(r.tag)] : undefined } }, () => 'ok');
  let spec: any; let page = '';
  if (c.from === 'spec') spec = JSON.parse(JSON.stringify(M.generateOpenAPISpec(app.routes, options)));
  else {
    app.docs(at, options);
    if (mount !== '/') { const outer = new App(); outer.route(mount, app); app = outer; }
    const r = await ask(app, join(mount, at, 'json'));
    if (r.status !== 200 || !String(r.headers.get('content-type')).includes('application/json')) fail('docs: the JSON has no address', { status: r.status, at: join(mount, at, 'json') });
    spec = await r.json();
    const p = await ask(app, join(mount, at));
    page = await p.text();
    if (p.status !== 200 || !page.includes(`data-url="${join(mount, at, 'json')}"`)) fail('docs: the page asks for the JSON at another address', { status: p.status, page: page.slice(0, 600) });
  }
  if (JSON.stringify(options) !== given) fail('docs: the options of the app are changed', options);
  const moved = c.from === 'app' ? mount : '/';
  const { title, version, description } = options;
  if (spec.info.version !== (version ?? '1.0.0') || (title && spec.info.title !== title) || spec.info.description !== description) fail('docs: title, version or description is another', { info: spec.info, title, version, description });
  if (!same(spec.servers ?? [], options.servers) || !same(spec.tags ?? [], options.tags) || !same(spec.security ?? [], options.security)) fail('docs: servers, tags or security are others', { servers: spec.servers, tags: spec.tags, security: spec.security });
  if (!same(spec.components?.securitySchemes ?? {}, schemes)) fail('docs: the securitySchemes are others', { got: spec.components, schemes });
  const wanted = new Map<string, any>();
  for (const r of routes) if (!hidden.includes(r.path) && !(c.from === 'spec' && ['/docs', '/docs/json'].includes(r.path)) && !(c.from === 'app' && [at, `${at}/json`, '/docs', '/docs/json'].includes(r.path))) wanted.set(`${r.docVerb.toLowerCase()} ${join(moved, r.path).replace(/\/:([^/]+)/g, '/{$1}')}`, r);
  const found = Object.entries<any>(spec.paths).flatMap(([p, ops]) => Object.entries<any>(ops).map(([m, op]) => [`${m} ${p}`, op] as const));
  for (const [key] of found) if (!wanted.has(key) && !(moved !== '/' && /\/docs(?:\/json)?$/.test(key))) fail('docs: a path is listed that excludePaths hides, or that is no route', { key, excludePaths, moved });
  for (const [key, r] of wanted) {
    const op = found.find(([k]) => k === key)?.[1];
    if (!op) fail('docs: a route is missing', { key, found: found.map(([k]) => k) });
    if (op.summary !== (clean(r.summary) || op.summary) || (op.description ?? '') !== clean(r.about) || (op.tags?.[0] ?? '') !== clean(r.tag)) fail('docs: the detail of a route is another', { key, op, r });
    const params = [...key.matchAll(/\{([^/]+)\}/g)].map((m) => m[1]);
    if (!same((op.parameters ?? []).map((p: any) => p.name), params)) fail('docs: the parameters of a path are others', { key, got: op.parameters });
  }
  const url = clean(c.page);
  for (const html of [page, M.renderDocsHTML(url, title)].filter(Boolean)) {
    const tags = html.replace(/<title>[^<]*<\/title>/, '').match(/<[^>]*>/g) ?? [];
    if (tags.length !== 13 || (html.match(/</g) ?? []).length !== 15) fail('docs: a text of the options becomes HTML', { html: html.slice(0, 900) });
  }
  const attr = /data-url="([^"]*)"><\/script>/.exec(M.renderDocsHTML(url))?.[1] ?? fail('docs: the address leaves its attribute', url);
  if (attr.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') !== url) fail('docs: the page asks for the JSON at another address', { attr, url });
  return [`docs:${c.side}:${c.from}:${moved !== '/'}:${hidden.length > 0}`];
};

// ---- health check, and the time of the server ---------------------------------------------------------------------------
const runHealth = async (c: Extract<Case, { kind: 'health' }>, t: Target): Promise<string[]> => {
  const { M, App } = await appOf(t, c.side);
  const seg = (s: string) => { const p = join(s.replace(/[^\w/-]/g, '')); return p === '/' ? undefined : p; };
  const [path, readyPath] = [seg(c.path), seg(c.readyPath)];
  let state = new Map(c.checks.filter((x) => !UNSAFE.has(x.name)).map((x) => [clean(x.name), x.does]));
  const checks: any = c.checks.length ? Object.fromEntries([...state.keys()].map((k) => [k, () => {
    const does = state.get(k);
    if (does === 'throw') throw new Error('secret-db-password');
    if (does === 'reject') return Promise.reject(new Error('secret-db-password'));
    if (does === 'late') return sleep(2).then(() => true);
    return does === 'ok' ? true : does === 'none' ? undefined : false;
  }])) : undefined;
  const app = new App();
  const metric = c.timing.replace(/[^\w-]/g, '');
  if (metric) app.use(M.serverTiming(metric));
  app.use(M.healthcheck({ path, readyPath, version: clean(c.version) || undefined, checks }));
  const one = async (at: string) => {
    const r = await ask(app, at);
    const raw = await r.text();
    if (raw.includes('secret-db')) fail('health: the reply shows the error of a check', raw);
    const body = JSON.parse(raw);
    const good = [...state.values()].every((d) => d === 'ok' || d === 'late');
    if (r.status !== (good ? 200 : 503) || body.status !== (good ? 'ok' : 'degraded')) fail('health: another status than the checks give', { status: r.status, body, state: [...state] });
    const expected = c.checks.length ? Object.fromEntries([...state].map(([k, d]) => [k, d === 'ok' || d === 'late' ? 'ok' : 'fail'])) : undefined;
    if (show(body.checks) !== show(expected)) fail('health: a check is missing or wrong', { got: body.checks, expected });
    if ((body.version ?? '') !== clean(c.version)) fail('health: another version', { got: body.version, version: c.version });
    if (typeof body.uptimeMs !== 'number' || body.uptimeMs < 0 || Number.isNaN(Date.parse(body.timestamp))) fail('health: a time is wrong', body);
    if (metric && !new RegExp(`^${metric};dur=[\\d.]+$`).test(r.headers.get('server-timing') ?? '')) fail('health: serverTiming() sends another header', { got: r.headers.get('server-timing'), metric });
  };
  await Promise.all([one(path ?? '/health'), one(readyPath ?? path ?? '/health')]);
  // A dependency that comes back or goes away is seen at once
  state = new Map([...state].map(([k, d]) => [k, d === 'ok' ? 'false' : 'ok']));
  await one(path ?? '/health');
  return [`health:${c.side}:${c.checks.length}:${readyPath !== undefined}`];
};

// ---- the schemas of a route ---------------------------------------------------------------------------------------------
const PARTS = ['body', 'query', 'params', 'headers', 'cookies'];
const runSchema = async (c: Extract<Case, { kind: 'schema' }>, t: Target): Promise<string[]> => {
  const M = await t.lib();
  const { BareJS, schemaValidator, createResponseFilter, isStatusResponseMap, Type, Z } = M;
  const make = (key: string): any => (c.engine === 'zod' ? Z.object({ [key]: Z.number().int().min(1).max(9), b: Z.string().max(3).optional() })
    : c.engine === 'typebox' ? Type.Object({ [key]: Type.Integer({ minimum: 1, maximum: 9 }), b: Type.Optional(Type.String({ maxLength: 3 })) })
      : { type: 'object', properties: { [key]: { type: 'integer', minimum: 1, maximum: 9 }, b: { type: 'string', maxLength: 3 } }, required: [key] });
  const S = make('a');
  const parts = PARTS.filter((p) => c.parts.includes(p));
  const maxBodySize = Math.max(0, Math.floor(c.maxBodySize));
  const status = c.reply === 'other' ? 404 : 200;
  const response = c.map ? { 200: S, 404: make('e') } : S;
  if (isStatusResponseMap(S) || isStatusResponseMap(response) !== c.map) fail('schema: isStatusResponseMap() is wrong', { map: c.map });
  let seen: any; let ran = 0;
  const app = new BareJS();
  const detail = { summary: 'S', description: 'D', tags: ['T'], mcp: false };
  app.post('/x/:a', schemaValidator({ ...Object.fromEntries(parts.map((p) => [p, S])), response, stripUnknown: c.stripUnknown, maxBodySize, detail }), async (ctx: any) => {
    ran++; seen = { body: ctx.body, query: { ...ctx.query }, params: { ...ctx.params }, cookies: { ...ctx.cookies } };
    const good: any = c.map && status === 404 ? { e: 2 } : { a: 2 };
    if (c.reply === 'more' || c.reply === 'other') { good.secret = 'S3CRET'; good.b = 'ok'; }
    if (c.reply === 'wrong') good.a = 'S3CRET';
    if (c.reply === 'response') return Response.json({ own: 1 });
    return status === 200 ? good : ctx.status(status).json(good);
  });
  const a = clean(c.a).replace(/[^\w.-]/g, ''); const b = ascii(c.b).replace(/[^\w]/g, '');
  if (a === '' || a === '.' || a === '..') return ['schema:none'];
  const isNumber = /^[1-9]$/.test(a);
  // Ways to write a number that the libraries may read or refuse
  const unsure = !isNumber && Number.isFinite(Number(a)) && Number(a) >= 1 && Number(a) <= 9;
  const okay = isNumber && b.length <= 3;
  const json = JSON.stringify({ a: isNumber ? Number(a) : a, b, ...(c.more ? { extra: 1 } : {}), ...(c.pad > 0 ? { pad: 'x'.repeat(Math.min(5000, c.pad)) } : {}) });
  const r = await ask(app, `/x/${a}?a=${a}&b=${b}${c.more ? '&extra=1' : ''}`, { method: 'POST', body: json, headers: { 'content-type': 'application/json', a, b, cookie: `a=${a}; b=${b}${c.more ? '; extra=1' : ''}` } });
  const raw = await r.text();
  if (unsure) return ['schema:unsure'];
  const tooBig = parts.includes('body') && json.length > maxBodySize;
  // `b` is no path parameter, so only `a` counts there
  const wrong = parts.filter((p) => (p === 'params' ? !isNumber : !okay));
  if (ran !== (tooBig || wrong.length > 0 ? 0 : 1)) fail(ran ? 'schema: the handler runs with input that the schema refuses' : 'schema: good input is refused', { wrong, tooBig, status: r.status, raw });
  if (!ran) {
    if (r.status !== 400 && !(tooBig && r.status === 413)) fail('schema: refused input gets another status', { status: r.status, raw, wrong, tooBig });
    if (tooBig && wrong.every((p) => p === 'body') && r.status !== 413) fail('schema: a body over maxBodySize gets another status', { status: r.status, maxBodySize, size: json.length });
    const code = JSON.parse(raw).code;
    const first = ['params', 'query', 'headers', 'cookies'].find((p) => wrong.includes(p));
    if (first && r.status === 400 && code !== `${first.toUpperCase()}_INVALID`) fail('schema: the reply names another part', { code, first });
    return [`schema:refused:${c.engine}:${first ?? 'body'}`];
  }
  for (const p of parts) {
    if (p === 'headers') continue;
    const got = seen[p];
    const want: any = { a: Number(a), ...(p === 'params' ? {} : { b }) };
    if (got.a !== want.a || (p !== 'params' && (got.b ?? '') !== b)) fail('schema: the handler gets another value', { part: p, got, want });
    if (c.stripUnknown && Object.keys(got).some((k) => k !== 'a' && k !== 'b')) fail('schema: stripUnknown keeps a field that the schema does not have', { part: p, got });
    if (!c.stripUnknown && c.engine !== 'zod' && c.more && p !== 'params' && !('extra' in got)) fail('schema: a field is dropped without stripUnknown', { part: p, got });
  }
  if (raw.includes('S3CRET')) fail('schema: a field that the response schema does not have reaches the client', { raw, reply: c.reply, map: c.map });
  const wantStatus = c.reply === 'wrong' || (c.reply === 'other' && !c.map) ? undefined : c.reply === 'other' ? 404 : 200;
  if (wantStatus !== undefined && r.status !== wantStatus) fail('schema: a good reply gets another status', { status: r.status, raw });
  if (c.reply === 'wrong' && r.status !== 500) fail('schema: a reply that breaks its schema is sent', { status: r.status, raw });
  const direct = await createResponseFilter(response)({ a: 2, secret: 'S3CRET' }, 200);
  if (direct instanceof Response || JSON.stringify(direct) !== '{"a":2}') fail('schema: createResponseFilter() keeps a field that the schema does not have', { direct });
  return [`schema:${c.engine}:${c.reply}:${c.map}:${parts.length}`];
};

const runWscheck = async (c: Extract<Case, { kind: 'wscheck' }>, t: Target): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const app = new BareJS();
  const events: any[] = [];
  app.ws('/ws', {
    body: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] },
    ...(c.own ? { onValidationError: (ws: any, e: any) => { events.push(['bad', typeof e.raw === 'string' ? e.raw : String(e.raw), typeof e.code]); ws.send('bad'); } } : {}),
    message: (ws: any, m: any) => { events.push(['good', m.n]); ws.send(`good ${m.n}`); }
  });
  const port = await t.serve(app);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  t.cleanup(() => ws.close());
  const got: string[] = [];
  ws.onmessage = (e) => { got.push(String(e.data)); };
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = () => bad(new Violation('ws: cannot connect', String(port))); });
  const msgs = c.wsMsgs.map(clean).slice(0, 20);
  const good = (m: string) => { try { const v = JSON.parse(m); return v !== null && typeof v === 'object' && !Array.isArray(v) && Number.isInteger(v.n); } catch { return false; } };
  for (const m of msgs) ws.send(m);
  for (let i = 0; i < 400 && got.length < msgs.length && ws.readyState === 1; i++) await sleep(5);
  if (got.length !== msgs.length) fail('ws: a message gets no answer', { sent: msgs, got, state: ws.readyState });
  msgs.forEach((m, i) => {
    if (good(m) ? !got[i]!.startsWith('good') : got[i]!.startsWith('good')) fail(good(m) ? 'ws: a good message is refused' : 'ws: a message that the schema refuses reaches the handler', { m, got: got[i] });
    if (c.own && !good(m) && (got[i] !== 'bad' || !same(events[i], ['bad', m, 'string']))) fail('ws: onValidationError() gets another message', { m, got: got[i], event: events[i] });
  });
  return [`ws:${c.own}:${msgs.some(good)}`];
};

const runRpc = async (c: Extract<Case, { kind: 'rpc' }>, t: Target): Promise<string[]> => {
  const { App } = await appOf(t, c.side);
  const max = Math.max(1, Math.floor(c.maxBatchSize));
  let ran = 0;
  const app = new App();
  app.rpc('/rpc', { add: (p: any) => { ran++; return p ?? null; }, boom: () => { ran++; throw new Error('S3CRET'); } }, { maxBatchSize: max });
  const calls = c.calls.map((x) => ({ jsonrpc: '2.0', method: clean(x.m), params: x.p, ...(x.id === null ? {} : { id: typeof x.id === 'string' ? clean(x.id) : x.id }) }));
  const payload = c.single ? calls[0] : calls;
  if (payload === undefined) return ['rpc:none'];
  const r = await ask(app, '/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const raw = await r.text();
  if (!c.single && (calls.length === 0 || calls.length > max)) {
    if (r.status !== 400 || ran > 0) fail('rpc: a batch over maxBatchSize runs', { status: r.status, ran, max, size: calls.length });
    return ['rpc:batch-refused'];
  }
  const all = c.single ? [calls[0]!] : calls;
  if (ran !== all.filter((x) => x.method === 'add' || x.method === 'boom').length) fail('rpc: another number of calls runs', { ran, all });
  const answered = all.filter((x) => 'id' in x);
  if (answered.length === 0) { if (r.status !== 204 || raw !== '') fail('rpc: a notification is answered', { status: r.status, raw }); return ['rpc:quiet']; }
  const back = JSON.parse(raw); const list = Array.isArray(back) ? back : [back];
  if (Array.isArray(back) === c.single || list.length !== answered.length) fail('rpc: another number of answers', { got: list.length, want: answered.length });
  answered.forEach((x, i) => {
    const y = list[i];
    if (y.id !== x.id) fail('rpc: an answer has another id', { x, y });
    if (x.method === 'add' ? show(y.result) !== show(plain(x.params) ?? null) : x.method === 'boom' ? y.error?.code !== -32603 : y.error?.code !== -32601) fail('rpc: another answer', { x, y });
  });
  return [`rpc:${c.side}:${answered.length}`];
};

// ---- names of parameters ------------------------------------------------------------------------------------------------
/** A pattern, values that fit, and one that does not. */
const LIKE: Array<[string, string, string]> = [['', '7', ''], ['[0-9]{4}', '2024', 'x'], ['[^.]+', 'ab', 'a.b'], ['a{1,2}', 'aa', 'aaa'], ['\\d+', '12', 'x'], ['[^/]+', 'ab', 'a%2Fb'], ['a{2}/?|b\\/c', 'aa', 'aaa']];
/** All that reads the path of a route has to find the same parameters in it: the router, the docs, mcp(), the client and WebSockets. */
const runNames = async (c: Extract<Case, { kind: 'names' }>, t: Target): Promise<string[]> => {
  const { App } = await appOf(t, c.side);
  const { mcp } = await t.lib('mcp');
  const { bareClient } = await t.lib('client');
  const pars = c.pars.map((p) => ({ name: clean(p.par).replace(/[\s/{}?*\\%\u0000-\u001f\u007f-\u009f]/g, ''), like: LIKE[Math.abs(Math.floor(p.like)) % LIKE.length]!, fixed: p.fixed.replace(/[^\w:.-]/g, '').replace(/^[:.]+/, '') || 'f' }))
    .filter((p, i, l) => p.name !== '' && !UNSAFE.has(p.name) && l.findIndex((x) => x.name === p.name) === i);
  if (pars.length === 0) return ['names:none'];
  const mark = (i: number) => (i === pars.length - 1 && c.last === '?' ? '?' : '');
  const path = pars.map((p, i) => `/${p.fixed}/:${p.name}${p.like[0] && `{${p.like[0]}}`}${mark(i)}`).join('');
  const url = pars.map((p) => `/${p.fixed}/${p.like[1]}`).join('');
  const want = Object.fromEntries(pars.map((p) => [p.name, p.like[1]]));
  const app = new App();
  app.get(path, (ctx: any) => ctx.json({ ...ctx.params }));
  let opened: any;
  if (c.side === 'main') app.ws(path, { open: (ws: any) => { opened = { ...ws.data.params }; ws.close(1000, 'ok'); }, message() {} });
  if (c.side === 'main') app.use(mcp());
  const check = (who: string, got: any, wanted: any = want): void => { if (!same(got, wanted)) fail(`names: ${who} has other parameters than the route`, { path, got, want: wanted }); };
  const viaWs = async (at: string): Promise<any> => {
    opened = undefined;
    await new Promise<void>((done) => { bareClient(app).ws(at).onClose(() => done()); });
    return opened;
  };
  check('the handler', await (await ask(app, url)).json());
  const { paths } = (await t.lib()).generateOpenAPISpec(app.routes);
  const shown = `${pars.map((p) => `/${p.fixed}/{${p.name}}`).join('')}`;
  check('the page of the docs', (paths[shown]?.get?.parameters ?? []).map((p: any) => p.name), pars.map((p) => p.name));
  if (c.side === 'main') {
    const rpc = async (method: string, params: any): Promise<any> => (await (await ask(app, '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
    const tool = (await rpc('tools/list', {})).tools.find((x: any) => pars.every((p) => Object.hasOwn(x.inputSchema.properties ?? {}, p.name)));
    if (!tool || !/^[\w-]{1,64}$/.test(tool.name)) fail('names: mcp() has no good tool for the route', { path, tool });
    check('the tool of mcp()', JSON.parse((await rpc('tools/call', { name: tool.name, arguments: want })).content[0].text));
    check('the WebSocket', await viaWs(url));
  }
  check('bareClient()', await bareClient(app).get(path, { params: want }));
  const end = pars[pars.length - 1]!;
  const short = url.slice(0, -end.like[1].length - 1);
  const less = Object.fromEntries(Object.entries(want).filter(([k]) => k !== end.name));
  if (c.last === '?') {
    check('the handler without the last part', await (await ask(app, short)).json(), less);
    if (c.side === 'main') check('the WebSocket without the last part', await viaWs(short), less);
  }
  if (c.wrong && end.like[2]) {
    const at = `${short}/${end.like[2]}`;
    if ((await ask(app, at)).status !== 404) fail('names: a pattern lets a wrong value through', { path, at });
    if (c.side === 'main' && (await viaWs(at)) !== undefined) fail('names: a pattern of a WebSocket route lets a wrong value through', { path, at });
  }
  return [`names:${c.side}:${pars.length}:${end.like[0]}:${c.last}`];
};

const RUN: Record<Case['kind'], (c: any, t: Target) => Promise<string[]>> = { tree: runTree, names: runNames, client: runClient, docs: runDocs, health: runHealth, schema: runSchema, wscheck: runWscheck, rpc: runRpc };
const SIDES = ['main', 'edge'] as const;
const SEGS = ['/', '/a', '/b', '/a/b', '/:id', '/:id/b', 'x', '//a/', '/a/:id?', '/:id?'];
const TEXTS = ['', 'API', '<script>x</script>', '"\'&<>', 'ລາວ', '</title>', '1.2'];
const listOf = <T>(r: Rng, min: number, max: number, make: () => T): T[] => Array.from({ length: r.int(min, max) }, make);
const rich = (r: Rng, depth = 0): Rich => r.pick<() => Rich>([
  () => null, () => true, () => r.int(-5, 5), () => 1.5, () => text(r), () => ({ t: 'date', v: r.int(0, 1e9) }), () => ({ t: 'big', v: '123456789012345678901' }), () => ({ t: 'url', v: '' }),
  ...(depth > 3 ? [] : [() => listOf(r, 0, 3, () => rich(r, depth + 1)), () => ({ t: 'map', v: listOf(r, 0, 2, () => rich(r, depth + 1)) }), () => ({ t: 'set', v: [rich(r, depth + 1)] }), () => ({ a: rich(r, depth + 1), $bare: rich(r, depth + 1) }), () => ({ [r.pick(['k', '$bare', 'ລາວ', 'v'])]: rich(r, depth + 1), v: rich(r, depth + 1) })])
])();
const node = (r: Rng, depth: number): Node => ({
  how: r.pick(['group', 'route', 'use'] as const), under: r.pick(['/', '/a', '/b', 'x/', '']), pre: r.pick(['', '', '/p', '/']), mws: r.int(0, 2), own: r.pick([0, 0, 1, 2]), plug: r.pick(['', '', 'plug', 'two']), pseed: r.pick([null, 1, 2]),
  rts: listOf(r, 0, 4, () => ({ verb: r.pick([...VERBS, 'ALL']), at: r.pick(SEGS) })), kids: depth > 2 ? [] : listOf(r, 0, 2, () => node(r, depth + 1))
});

const gens: Record<Case['kind'], (r: Rng, side: Side) => Case> = {
  tree: (r, side) => ({ kind: 'tree', side, base: r.pick(['', '', '/api', '/api/v1/']), globals: r.int(0, 2), tree: node(r, 0) }),
  names: (r, side) => ({ kind: 'names', side, pars: listOf(r, 1, 3, () => ({ par: r.pick(['id', 'user-id', 'name.json', 'ລະຫັດ', 'a$b', 'a+', 'x_1', 'a-:b', 'a(b)', '$1', '$&', '-', 'id2', text(r)]), like: r.int(0, 6), fixed: r.pick(['f', 'a', 'x:run', 'v1.2']) })), last: r.pick(['', '?', 'none'] as const), wrong: r.bool() }),
  client: (r) => ({ kind: 'client', via: r.pick(['main', 'edge', 'client'] as const), way: r.pick(['plain', 'safe', 'rpc', 'treaty', 'bareRpc'] as const), call: r.pick(['get', 'post', 'put', 'patch', 'delete'] as const), id: r.bool(0.4) ? r.pick(['1', '', '..', '.', 'a/b', '%2e%2e', '?x=1', 'ລາວ', ':name', 'get']) : text(r) || '7', name: r.bool() ? 'n' : text(r) || 'n', query: listOf(r, 0, 3, () => [r.pick(['q', 'a b', 'x&y', 'ລາວ', 'q']), r.bool() ? text(r) : r.pick([1, true, 0, false, -1.5])]), head: r.pick(['', 'v', 'a, b']), preset: r.pick(['', 'p']), send: rich(r), transform: r.bool(), ownFetch: r.bool(0.3), abort: r.pick(['no', 'no', 'no', 'before', 'while', 'after'] as const), code: r.pick([200, 200, 201, 400, 404, 500]) }),
  docs: (r, side) => ({ kind: 'docs', side, from: r.pick(['app', 'app', 'spec'] as const), title: r.pick(TEXTS), version: r.pick(['', '1.2.3', '"']), description: r.pick(TEXTS), servers: listOf(r, 0, 2, () => ({ url: r.pick(['https://a.test', '/v1', '"']), description: r.pick(TEXTS) })), tags: listOf(r, 0, 2, () => ({ name: r.pick(TEXTS), description: r.pick(TEXTS) })), schemes: listOf(r, 0, 2, () => r.pick(['key', 'oauth'])), docAt: r.pick(['/docs', '/docs', '/api-docs', 'd/']), mount: r.pick(['/', '/', '/v1', '/a/b']), docRts: listOf(r, 0, 5, () => ({ docVerb: r.pick(['GET', 'POST', 'DELETE']), path: r.pick(['/', '/a', '/a/:id', '/b/:id/c', '/docs2']), summary: r.pick(TEXTS), about: r.pick(TEXTS), tag: r.pick(['', 'T', 'ລາວ']) })), hide: listOf(r, 0, 2, () => r.int(0, 4)), page: r.bool() ? '/docs/json' : text(r) }),
  health: (r, side) => ({ kind: 'health', side, path: r.pick(['', '/live', 'live']), readyPath: r.pick(['', '/ready', '/live', '/health']), version: r.pick(['', '1.0', 'ລາວ']), checks: listOf(r, 0, 4, () => ({ name: r.pick(['db', 'redis', 'a b', 'toString', '1']), does: r.pick(['ok', 'ok', 'false', 'throw', 'reject', 'late', 'none'] as const) })), timing: r.pick(['', 'app', 'db']) }),
  schema: (r) => ({ kind: 'schema', engine: r.pick(['plain', 'typebox', 'zod'] as const), parts: PARTS.filter(() => r.bool(0.4)), stripUnknown: r.bool(), a: r.pick(['1', '5', '9', '5', '0', '10', 'x', '1.5', '-1', '']), b: r.pick(['', 'ok', 'abc', 'abcd']), more: r.bool(), reply: r.pick(['good', 'more', 'wrong', 'other', 'response'] as const), map: r.bool(), maxBodySize: r.pick([1_000_000, 100, 13, 0]), pad: r.pick([0, 0, 50, 3000]) }),
  wscheck: (r) => ({ kind: 'wscheck', own: r.bool(0.7), wsMsgs: listOf(r, 1, 5, () => r.pick(['{"n":1}', '{"n":"1"}', '{', '5', 'null', '[]', '', '{"n":1.5}', text(r)])) }),
  rpc: (r, side) => ({ kind: 'rpc', side, maxBatchSize: r.pick([1, 2, 3, 100]), calls: listOf(r, 0, 5, () => ({ m: r.pick(['add', 'add', 'boom', 'none', 'toString', '__proto__']), id: r.pick([1, 'x', null, 0, '']), p: r.pick([[1], { a: 1 }, null, 'x']) })), single: r.bool(0.3) })
};
const KINDS = Object.keys(gens) as Array<Case['kind']>;
/** Always the same choices, so that seeds stay the same. */
const steady = (n: number): Rng => { let s = n * 7919 + 1; const next = () => { s = (s * 48271) % 2147483647; return s / 2147483647; }; const r: any = { int: (a: number, b: number) => a + Math.floor(next() * (b - a + 1)), bool: (p = 0.5) => next() < p, pick: (l: any[]) => l[Math.floor(next() * l.length)], string: (k: number) => 'abcdefgh'.slice(0, k) }; return r; };

const area: Area<Case> = {
  id: 29, name: 'routes', title: 'Trees of routers, the typed client, the docs and route schemas', engines: ['bun', 'http'], timeoutMs: 15_000,
  free: ['par', 'fixed', 'like', 'under', 'pre', 'base', 'at', 'id', 'name', 'query', 'head', 'preset', 'v', 'title', 'version', 'description', 'url', 'summary', 'about', 'tag', 'page', 'path', 'readyPath', 'a', 'b', 'wsMsgs', 'm', 'p', 'maxBatchSize', 'maxBodySize', 'pad', 'hide', 'mws', 'own'],
  seeds: KINDS.flatMap((kind, i) => SIDES.flatMap((side, k) => [0, 1, 2].map((n) => gens[kind](steady(i * 31 + k * 7 + n + 1), side)))),
  gen: (r: Rng): Case => gens[r.pick(KINDS.concat('tree', 'client', 'schema'))](r, r.pick(SIDES)),
  async run(c, t) {
    try { return await RUN[c.kind](c, t); }
    catch (e: any) { if (e instanceof Violation) throw e; return fail(`routes: a call fails (${c.kind})`, `${e?.name}: ${e?.message}\n${e?.stack}`); }
  }
};
export default area;
