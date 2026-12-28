/** `BareJS`, `BareRouter` and `BareEdge`: routing, hooks, plugins, JSON-RPC, OpenAPI, cron, server, WebSocket. */
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { exchange, wsHandshake } from '../fuzz/net.ts';
import { moduleFiles } from '../surface.ts';
import { EMOJI, LAO, TEXTS, WRONG, capture, checksOf, each, env, eq, failsWith, is, jsonInit, makeCertificate, ok, req, sleep, until, wrongOptions, type Tools } from './lib.ts';

const main = checksOf('');
const both = checksOf('', 'edge');
const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'];
const COMMON = [200, 201, 202, 203, 204, 206, 301, 302, 303, 304, 307, 308, 400, 401, 403, 404, 405, 409, 410, 413, 415, 418, 422, 429, 451, 500, 501, 502, 503, 504];

both({ covers: ['App', 'App.{get,post,put,patch,delete,options,head,all,fetch,request}()'], kind: 'basic', name: 'each HTTP method reaches its own route, all() takes any method' }, async (t) => {
  const app = new t.App();
  for (const m of METHODS) app[m]('/one', (ctx: any) => { ctx.setHeader('x-route', m); return { m }; });
  app.all('/any', (ctx: any) => { ctx.setHeader('x-route', ctx.req.method); return 'any'; });
  for (const m of METHODS) {
    const res = await app.fetch(req('/one', { method: m.toUpperCase() }));
    is(res.status, 200, m);
    is(res.headers.get('x-route'), m);
    const body = await res.text();
    if (m === 'head') is(body, ''); else eq(JSON.parse(body), { m });
    is((await app.request('/any', { method: m.toUpperCase() })).headers.get('x-route'), m.toUpperCase());
  }
  const only = new t.App().post('/p', () => 1);
  is((await only.request('/p')).status, 404);
  is((await only.request('/none', { method: 'POST' })).status, 404);
});
both({ covers: ['App.get()', 'Ctx.params'], kind: 'basic', name: 'parameters, optional parameters, patterns and wildcards' }, async (t) => {
  const p = (ctx: any) => ({ ...ctx.params });
  const app = new t.App().get('/u/:id', p).get('/n/:n{[0-9]+}', p).get('/o/:a?', p).get('/w/*', p).get('/u/me', () => 'me');
  const get = async (path: string) => { const r = await app.request(path); return r.status === 200 ? r.json() : r.status; };
  eq(await get('/u/7'), { id: '7' });
  eq(await get(`/u/${encodeURIComponent(LAO)}`), { id: LAO });
  eq(await get(`/u/${encodeURIComponent(EMOJI)}`), { id: EMOJI });
  eq(await get('/n/12'), { n: '12' });
  is(await get('/n/x'), 404);
  is((await app.request('/o')).status, 200);
  eq(await get('/o/1'), { a: '1' });
  eq(await get('/w/a/b'), { '*': 'a/b' });
  is(await (await app.request('/u/me')).text(), 'me');
});
both({ covers: ['App.{get,post,put,patch,delete,options,head,all}()'], kind: 'wrong-input', name: 'a route whose handler is not a function is refused' }, async (t) => {
  for (const m of [...METHODS, 'all']) {
    for (const bad of [undefined, null, 1, 'text']) {
      await failsWith(() => new t.App()[m]('/', bad), /expected a middleware function/);
    }
  }
});
main({ covers: ['App.get()'], kind: 'wrong-input', name: 'a route with a path only is refused or answers' }, async (t) => {
  let app: any;
  try { app = new t.App().get('/'); } catch { return; }
  ok(await app.request('/') instanceof Response, 'fetch() gave no Response');
});
both({ covers: ['App.{fetch,request}()'], kind: 'wrong-input', name: 'strange paths and queries give an answer below 500' }, async (t) => {
  const app = new t.App().get('/a/:x', (c: any) => ({ x: c.params.x, q: { ...c.query } })).post('/a/:x', (c: any) => c.params.x).get('/', () => 'root');
  await each(TEXTS, async (s) => {
    for (const path of [`/a/${s}`, `/a/${encodeURIComponent(s.replace(/\ud800/, ''))}`, `/?${s}`, `/a/1?x=${s}&${s}=1`]) {
      let r: Request;
      try { r = req(path); } catch { continue; }
      const res = await app.fetch(r);
      ok(res.status < 500, `${res.status} for ${path.slice(0, 40)}`);
    }
  });
});
both({ covers: ['App.fetch()', 'Ctx.{status,json}()'], kind: 'basic', name: 'common statuses arrive unchanged; 204, 205 and 304 have no body' }, async (t) => {
  const app = new t.App().get('/:code', (ctx: any) => ctx.status(Number(ctx.params.code)).json({ code: ctx.params.code })).get('/plain/:code', (ctx: any) => { ctx.status(Number(ctx.params.code)); return { a: 1 }; });
  await each([...COMMON, 205], async (code) => {
    for (const path of [`/${code}`, `/plain/${code}`]) {
      const res = await app.request(path);
      is(res.status, code);
      const body = await res.text();
      if ([204, 205, 304].includes(code)) is(body, ''); else ok(body.length > 2);
    }
  });
});
both({ covers: ['App.fetch()'], kind: 'basic', name: 'returned values become the documented responses' }, async (t) => {
  const app = new t.App().get('/s', () => 'text').get('/o', () => ({ a: LAO })).get('/arr', () => [1, 2]).get('/r', () => new Response('own', { status: 202 }))
    .get('/b', () => new Uint8Array([1, 2, 255])).get('/buf', () => new Uint8Array([7]).buffer).get('/blob', () => new Blob(['b'], { type: 'text/css' }))
    .get('/stream', () => new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('st')); c.close(); } })).get('/later', async () => { await sleep(1); return { late: true }; });
  is(await (await app.request('/s')).text(), 'text');
  const o = await app.request('/o');
  ok(o.headers.get('content-type')!.startsWith('application/json'));
  eq(await o.json(), { a: LAO });
  eq(await (await app.request('/arr')).json(), [1, 2]);
  const r = await app.request('/r');
  is(r.status, 202);
  is(await r.text(), 'own');
  eq([...new Uint8Array(await (await app.request('/b')).arrayBuffer())], [1, 2, 255]);
  eq([...new Uint8Array(await (await app.request('/buf')).arrayBuffer())], [7]);
  is(await (await app.request('/blob')).text(), 'b');
  is(await (await app.request('/stream')).text(), 'st');
  eq(await (await app.request('/later')).json(), { late: true });
});
both({ covers: ['App.prefix', 'App.basePath()'], kind: 'basic', name: 'prefix and basePath() come before every path' }, async (t) => {
  const app = new t.App({ prefix: '/api' }).get('/a', () => 1);
  is((await app.request('/api/a')).status, 200);
  is((await app.request('/a')).status, 404);
  const two = new t.App().basePath('/v1').get('/a', () => 1);
  is((await two.request('/v1/a')).status, 200);
  is((await two.request('/a')).status, 404);
});
both({ covers: ['App.prefix', 'App.basePath()', 'App'], kind: 'wrong-input', name: 'missing slashes, empty and Lao prefixes' }, async (t) => {
  for (const [prefix, path] of [['api', '/api/a'], ['/api/', '/api/a'], ['//api//', '/api/a'], ['', '/a'], [undefined, '/a'], [`/${encodeURIComponent(LAO)}`, `/${encodeURIComponent(LAO)}/a`]] as const) {
    is((await new t.App({ prefix }).get('/a', () => 1).request(path)).status, 200, `prefix ${prefix}`);
    if (prefix) is((await new t.App().basePath(prefix).get('/a', () => 1).request(path)).status, 200, `basePath ${prefix}`);
  }
  for (const v of [undefined, null, {}]) ok(new t.App(v as any).get('/', () => 1));
});
const onion = async (t: Tools) => {
  const log: string[] = [];
  const mw = (n: string) => async (_: any, next: any) => { log.push(`${n}>`); const r = await next(); log.push(`<${n}`); return r; };
  const app = new t.App().use(mw('a')).use(mw('b'), mw('c')).get('/', () => { log.push('h'); return 'x'; });
  is(await (await app.request('/')).text(), 'x');
  is(log.join(' '), 'a> b> c> h <c <b <a');
};
checksOf('edge')({ covers: ['App.use()'], kind: 'basic', name: '`await next()` waits for the handler' }, onion);
main({ covers: ['App.use()'], kind: 'basic', name: '`await next()` waits for the handler', known: 'on BareJS next() in a middleware of the user does nothing: `await next()` gives undefined before the handler runs, so code after it cannot see the response or its error (the OpenTelemetry example of docs/integrations.md needs it)' }, onion);
both({ covers: ['App.use()'], kind: 'basic', name: 'middleware runs in order before the handler and can answer itself; a named plugin is installed once' }, async (t) => {
  const log: string[] = [];
  const mw = (n: string) => (_: any, next: any) => { log.push(n); return next(); };
  const app = new t.App().use(mw('a')).use(mw('b'), mw('c')).get('/', () => { log.push('h'); return 'x'; });
  is(await (await app.request('/')).text(), 'x');
  eq(log, ['a', 'b', 'c', 'h']);
  const stop = new t.App().use(() => new Response('no', { status: 401 })).get('/', () => 'x');
  is((await stop.request('/')).status, 401);
  // A plugin with a name is installed once
  let n = 0;
  const plugin = (seed?: number) => ({ name: 'p', seed, install: (a: any) => { n++; a.get(`/p${n}`, () => 1); } });
  new t.App().use(plugin()).use(plugin()).use(plugin(2));
  is(n, 2);
});
const refusesNonMiddleware = async (t: Tools) => {
  await each([undefined, null, 1, 'text', {}], async (v) => {
    await failsWith(() => new t.App().use(v), /./);
    await failsWith(() => new t.App().group('/g', v, (g: any) => { g.get('/a', () => 'open'); }), /./);
  });
};
main({ covers: ['App.{use,group}()'], kind: 'wrong-input', name: 'something that is not middleware is refused, not ignored' }, refusesNonMiddleware);
checksOf('edge')({ covers: ['App.{use,group}()'], kind: 'wrong-input', name: 'something that is not middleware is refused, not ignored' }, refusesNonMiddleware);
both({ covers: ['App.{onRequest,onResponse}()'], kind: 'basic', name: 'request hooks can answer first, response hooks see the response' }, async (t) => {
  const seen: any[] = [];
  const headers = (a: any) => (a.req ?? a).headers;
  const app = new t.App().onRequest((a: any) => (headers(a).get('x-stop') ? new Response('stopped', { status: 418 }) : undefined))
    .onResponse((a: any, res: Response) => { seen.push([new URL((a.req ?? a).url).pathname, res.status]); }).get('/', () => 'x');
  is(await (await app.request('/')).text(), 'x');
  is((await app.request('/', { headers: { 'x-stop': '1' } })).status, 418);
  eq(seen[0], ['/', 200]);
});
both({ covers: ['App.{onRequest,onResponse,onError}()'], kind: 'wrong-input', name: 'an error in a request hook is answered, not lost' }, async (t) => {
  capture(t, 'error');
  for (const boom of [new Error('x'), Object.assign(new Error('no'), { status: 403 }), null, 'text']) {
    const res = await new t.App().onRequest(() => { throw boom; }).get('/', () => 'x').request('/');
    ok(res.status >= 400 && res.status < 600, `status ${res.status}`);
  }
});
both({ covers: ['App.{onError,setNotFound}()'], kind: 'basic', name: 'custom error and 404 answers; err.status is used without a handler' }, async (t) => {
  capture(t, 'error');
  const app = new t.App().get('/e', () => { throw new Error('boom'); }).onError((err: any, ctx: any) => ctx.status(499).json({ e: err.message })).setNotFound((ctx: any) => ctx.status(404).json({ mine: true }));
  const e = await app.request('/e');
  is(e.status, 499);
  eq(await e.json(), { e: 'boom' });
  const nf = await app.request('/zzz');
  is(nf.status, 404);
  eq(await nf.json(), { mine: true });
  is((await new t.App().get('/', () => { throw Object.assign(new Error('tea'), { status: 418 }); }).request('/')).status, 418);
  is((await new t.App().get('/', () => { throw new Error('x'); }).request('/')).status, 500);
});
both({ covers: ['App.{onError,setNotFound}()'], kind: 'attack', name: 'in production a 500 does not show the message of the error' }, async (t) => {
  env(t, 'NODE_ENV', 'production');
  capture(t, 'error');
  const res = await new t.App().get('/', () => { throw new Error('password=hunter2'); }).request('/');
  is(res.status, 500);
  ok(!(await res.text()).includes('hunter2'));
});
both({ covers: ['App.{group,route}()'], kind: 'basic', name: 'groups and mounted apps have their prefix and their own middleware' }, async (t) => {
  const guard = (ctx: any, next: any) => (ctx.req.headers.get('x-in') ? next() : new Response('no', { status: 401 }));
  const sub = new t.App().get('/s', () => 'sub');
  const app = new t.App().group('/g', guard, (g: any) => { g.get('/a', () => 'a'); }).group('/free', (g: any) => { g.get('/b', () => 'b'); }).route('/m', sub).get('/top', () => 'top');
  is((await app.request('/g/a')).status, 401);
  is(await (await app.request('/g/a', { headers: { 'x-in': '1' } })).text(), 'a');
  is(await (await app.request('/free/b')).text(), 'b');
  is(await (await app.request('/m/s')).text(), 'sub');
  is(await (await app.request('/top')).text(), 'top');
});
both({ covers: ['App.{group,route}()'], kind: 'wrong-input', name: 'group() and route() without a callback or app add no routes' }, async (t) => {
  await each([undefined, null, 1, 'x', {}], async (v) => {
    if (!t.edge) await failsWith(() => new t.App().group('/g', v), /./);
    else eq(new t.App().group('/g', v).listRoutes(), []);
    await failsWith(() => new t.App().route('/g', v), /./);
  });
});
both({ covers: ['App.{listRoutes,findRouteIssues,suggestRoute}()'], kind: 'basic', name: 'route list, duplicate report and "did you mean"' }, async (t) => {
  const app = new t.App().get('/users', () => 1).post('/users', () => 1);
  eq(app.listRoutes().map((r: any) => `${r.method} ${r.path}`), ['GET /users', 'POST /users']);
  eq(app.findRouteIssues(), []);
  ok(new t.App().get('/a', () => 1).get('/a', () => 2).findRouteIssues()[0].includes('/a'));
  ok(new t.App().get('/u/:id', () => 1).get('/u/:userId/x', () => 2).findRouteIssues().length > 0);
  ok(app.suggestRoute('GET', '/user').includes('/users'));
  ok(/GET|POST/.test(app.suggestRoute('PUT', '/users')));
  is(app.suggestRoute('GET', '/completely-other'), undefined);
});
both({ covers: ['App.suggestRoute()'], kind: 'wrong-input', name: 'any path is safe' }, (t) => each(TEXTS, (s) => { const r = new t.App().get('/a', () => 1).suggestRoute(s, s); ok(r === undefined || typeof r === 'string'); }));

both({ covers: ['App.trustProxy()', 'Ctx.ip'], kind: 'basic', name: 'forwarded addresses count only for a trusted proxy' }, async (t) => {
  const ip = async (trust: any, xff: string, peer = '10.0.0.1') => {
    const app = new t.App().trustProxy(trust).get('/', (c: any) => c.ip);
    return (await (await app.fetch(req('/', { headers: { 'x-forwarded-for': xff } }), t.edge ? { ip: peer, remoteAddr: { hostname: peer }, requestIP: () => ({ address: peer }) } : peer)).text());
  };
  const untrusted = await ip(false, '1.2.3.4');
  ok(untrusted !== '1.2.3.4', untrusted);
  is(await ip(true, '1.2.3.4'), '1.2.3.4');
  ok(await ip(['192.168.0.0/16'], '1.2.3.4') !== '1.2.3.4');
  if (!t.edge) is(await ip(['10.0.0.0/8'], '6.6.6.6, 1.2.3.4'), '1.2.3.4');
});
both({ covers: ['App.trustProxy()'], kind: 'wrong-input', name: 'strange forwarded headers and settings never give a 5xx' }, async (t) => {
  for (const trust of [true, [], [''], ['x'], ['999.1.1.1/99'], undefined]) for (const v of ['', ',,,', 'unknown', '::1', '[::1]:80', '1.2.3.4:99999', '"', 'x'.repeat(5000)]) {
    const res = await new t.App().trustProxy(trust as any).get('/', (c: any) => String(c.ip)).request('/', { headers: { 'x-forwarded-for': v } });
    is(res.status, 200);
  }
});
checksOf('edge')({ covers: ['App.trustProxy'], kind: 'basic', name: 'the trustProxy option equals trustProxy()' }, async (t) => {
  const app = new t.App({ trustProxy: true }).get('/', (c: any) => c.ip);
  is(await (await app.request('/', { headers: { 'x-forwarded-for': '1.2.3.4' } })).text(), '1.2.3.4');
  for (const v of [false, undefined]) ok(await (await new t.App({ trustProxy: v }).get('/', (c: any) => c.ip).request('/', { headers: { 'x-forwarded-for': '1.2.3.4' } })).text() !== '1.2.3.4');
});
checksOf('edge')({ covers: ['App.{prefix,trustProxy}'], kind: 'wrong-input', name: 'wrong option values' }, (t) => wrongOptions(['prefix', 'trustProxy'], (o) => new t.App(o).get('/', (c: any) => String(c.ip)).request('/')));

main({ covers: ['App.{poolSize,name,seed}', 'App.{pluginName,pluginSeed}'], kind: 'basic', name: 'pool size, and one install per name and seed' }, async (t) => {
  const pooled = new t.App({ poolSize: 4 }).get('/:v', async (c: any) => { const old = c.get('v'); c.set('v', c.params.v); await sleep(1); return { v: c.get('v'), old: old ?? null }; });
  for (let i = 0; i < 6; i++) eq(await (await pooled.request(`/${i}`)).json(), { v: String(i), old: null });
  const plugin = (seed: unknown) => new t.App({ name: 'plug', seed }).get(`/s${seed}`, () => 1);
  is(plugin(5).pluginName, 'plug');
  is(plugin(5).pluginSeed, 5);
  eq(new t.App().use(plugin(1)).use(plugin(1)).use(plugin(2)).listRoutes().map((r: any) => r.path), ['/s1', '/s2']);
});
main({ covers: ['App.{poolSize,name,seed,prefix}'], kind: 'wrong-input', name: 'wrong constructor options' }, (t) => wrongOptions(['poolSize', 'name', 'seed', 'prefix'], (o) => new t.App(o).all('/*', () => 1).get('/', () => 1).request('/')));
main({ covers: ['App.useLog()', 'App.useLog.{enabled,format,onLog}'], kind: 'basic', name: 'one line or entry per request' }, async (t) => {
  const lines = capture(t);
  const hit = async (o: any) => { lines.length = 0; await new t.App().useLog(o).get('/a', (c: any) => c.status(201).json({})).request('/a'); await sleep(5); return lines.length; };
  is(await hit(true), 1);
  ok(lines[0]!.includes('/a') && lines[0]!.includes('201'));
  is(await hit(false), 0);
  is(await hit({ enabled: false }), 0);
  is(await hit({ enabled: true, format: 'json' }), 1);
  const e = JSON.parse(lines[0]!);
  eq([e.level, e.method, e.path, e.status], ['info', 'GET', '/a', 201]);
  const got: any[] = [];
  await hit({ onLog: (x: any) => got.push(x) });
  eq([got.length, got[0].status, typeof got[0].durationMs], [1, 201, 'number']);
});
main({ covers: ['App.useLog.{enabled,format,onLog}'], kind: 'wrong-input', name: 'wrong logger options, and a sink that throws' }, async (t) => {
  capture(t); capture(t, 'error');
  await wrongOptions(['enabled', 'format'], (o) => new t.App().useLog(o).get('/', () => 1).request('/'));
});
main({ covers: ['App.useLog.onLog'], kind: 'wrong-input', name: 'a log sink that throws does not break the answer' }, async (t) => {
  is((await new t.App().useLog({ onLog: () => { throw new Error('sink'); } }).get('/', () => 1).request('/')).status, 200);
});
both({ covers: ['App.{derive,macro}()', 'App.macro.{beforeHandle,resolve}'], kind: 'basic', name: 'derived values and per-route macros' }, async (t) => {
  let disposed = 0;
  const app = new t.App().derive((c: any) => ({ who: c.req.headers.get('x-who') ?? 'nobody', res: { [Symbol.dispose]() { disposed++; } } }))
    .macro({ role: { beforeHandle: (c: any, v: string) => (c.who === v ? undefined : c.status(403).json({ need: v })), resolve: (_: any, v: string) => ({ asRole: v }) } })
    .get('/a', { role: 'boss' }, (c: any) => ({ who: c.who, asRole: c.asRole })).get('/b', { role: false }, (c: any) => ({ asRole: c.asRole ?? null }));
  is((await app.request('/a')).status, 403);
  eq(await (await app.request('/a', { headers: { 'x-who': 'boss' } })).json(), { who: 'boss', asRole: 'boss' });
  eq(await (await app.request('/b')).json(), { asRole: null });
  await until(() => disposed === 3);
});
both({ covers: ['App.{derive,macro}()', 'App.macro.{beforeHandle,resolve}'], kind: 'wrong-input', name: 'unknown macros and wrong definitions are refused' }, async (t) => {
  await failsWith(() => new t.App().get('/a', { rolee: 'x' }, () => 1), /./);
  await each([undefined, null, 1, 'x'], (v) => failsWith(() => new t.App().derive(v).get('/', () => 1).request('/').then((r: Response) => { if (r.status >= 500) throw new Error('500'); }), /./));
  await each([{ body: { beforeHandle() {} } }, { x: 1 }, { x: null }], async (v) => {
    let res: any;
    try { res = await new t.App().macro(v).get('/', () => 1).request('/'); } catch { return; }
    ok(res.status < 500);
  });
});
both({ covers: ['App.rpc()', 'App.rpc.maxBatchSize'], kind: 'basic', name: 'JSON-RPC 2.0: single, batch, notification, errors and the batch limit' }, async (t) => {
  const app = new t.App().rpc('/rpc', { add: ({ a, b }: any) => a + b, bad: () => { throw Object.assign(new Error('nope'), { expose: true }); } }, { maxBatchSize: 2 });
  const call = async (body: any) => { const r = await app.request('/rpc', jsonInit(body)); const text = await r.text(); return { status: r.status, body: text ? JSON.parse(text) : null }; };
  const one = (id: any, method = 'add') => ({ jsonrpc: '2.0', method, params: { a: 1, b: 2 }, id });
  eq((await call(one(1))).body, { jsonrpc: '2.0', result: 3, id: 1 });
  eq((await call([one(1), one('x')])).body.map((x: any) => [x.id, x.result]), [[1, 3], ['x', 3]]);
  is((await call(one(1, 'zzz'))).body.error.code, -32601);
  is((await call(one(1, 'constructor'))).body.error.code, -32601);
  eq((await call(one(1, 'bad'))).body.error, { code: -32603, message: 'nope' });
  is((await call('{')).body.error.code, -32700);
  const tooMany = await call([one(1), one(2), one(3)]);
  eq([tooMany.status, tooMany.body.error.code], [400, -32600]);
  is((await call({ jsonrpc: '2.0', method: 'add', params: { a: 1, b: 2 } })).body, null);
});
both({ covers: ['App.rpc()', 'App.rpc.maxBatchSize'], kind: 'wrong-input', name: 'anything that is not a call is an error object, never a 5xx' }, async (t) => {
  const app = new t.App().rpc('/rpc', { ping: () => 'pong' });
  await each([null, 1, 'x', [], [null], [[]], {}, { jsonrpc: '1.0', method: 'ping', id: 1 }, { jsonrpc: '2.0', method: 7, id: 1 }, { jsonrpc: '2.0', method: '__proto__', id: LAO }], async (v) => {
    const res = await app.request('/rpc', jsonInit(JSON.stringify(v)));
    ok(res.status < 500);
    const body: any = await res.json();
    ok([body].flat().every((x) => x.jsonrpc === '2.0' && x.error), JSON.stringify(body));
  });
});
both({ covers: ['App.rpc()'], kind: 'wrong-input', name: 'a notification gets no answer, also when it fails' }, async (t) => {
  capture(t, 'error');
  const app = new t.App().rpc('/rpc', { boom: () => { throw new Error('x'); }, fine: () => 1 });
  for (const method of ['fine', 'boom', 'missing']) is(await (await app.request('/rpc', jsonInit({ jsonrpc: '2.0', method }))).text(), '', method);
});

both({ covers: ['App.docs()', 'App.docs.{title,version,description,servers,tags,securitySchemes,security,excludePaths}', 'App.docs.servers.{url,description}', 'App.docs.tags.{name,description}'], kind: 'basic', name: 'OpenAPI JSON and page with every option' }, async (t) => {
  const options = {
    title: LAO, version: '2.3.4', description: 'about', servers: [{ url: 'https://api.test', description: 'main' }], tags: [{ name: 'T', description: 'tag' }],
    securitySchemes: { key: { type: 'apiKey', in: 'header', name: 'x-key' } }, security: [{ key: [] }], excludePaths: ['/hidden', '/d', '/d/json']
  };
  const app = new t.App().get('/seen/:id', () => 1).get('/hidden', () => 1).docs('/d', options);
  const page = await app.request('/d');
  ok(page.headers.get('content-type')!.includes('text/html'));
  const html = await page.text();
  ok(html.includes(LAO) && html.includes('/d/json'));
  const spec: any = await (await app.request('/d/json')).json();
  is(spec.openapi, '3.1.0');
  eq(spec.info, { title: LAO, version: '2.3.4', description: 'about' });
  eq([spec.servers, spec.tags, spec.security, spec.components.securitySchemes], [options.servers, options.tags, options.security, options.securitySchemes]);
  eq(Object.keys(spec.paths), ['/seen/{id}']);
  is((await new t.App().docs({ title: 'x' }).request('/docs/json')).status, 200);
});
checksOf('edge')({ covers: ['App.routes'], kind: 'basic', name: 'routes gives each route with its middleware and schemas' }, (t) => {
  const mw = (_c: any, next: any) => next();
  const { routes } = new t.App({ prefix: '/p' }).use(mw).post('/a/:id', { body: { type: 'object' } }, () => 1);
  eq(routes.map((r: any) => [r.method, r.path, r.handlers.length, r.handlers[0] === mw]), [['POST', '/p/a/:id', 3, true]]);
  eq(Object.keys(t.lib.generateOpenAPISpec(routes).paths), ['/p/a/{id}']);
});
both({ covers: ['App.docs.excludePaths'], kind: 'basic', name: 'excludePaths adds to the paths that docs() hides itself' }, async (t) => {
  const paths = async (o?: any) => Object.keys((await (await new t.App().get('/a', () => 1).get('/hidden', () => 1).docs('/d', o).request('/d/json')).json() as any).paths);
  eq(await paths(), ['/a', '/hidden']);
  eq(await paths({ excludePaths: ['/hidden'] }), ['/a']);
});
both({ covers: ['App.docs.{title,version,description,servers,tags,securitySchemes,security,excludePaths}'], kind: 'wrong-input', name: 'wrong docs options' }, (t) =>
  wrongOptions(['title', 'version', 'description', 'servers', 'tags', 'securitySchemes', 'security', 'excludePaths'], async (o) => { const app = new t.App().get('/', () => 1).docs('/docs', o); await app.request('/docs'); return app.request('/docs/json'); }, { allow: [500] }));

main({ covers: ['App.cron()', 'App.cron.{runOnStart,onError,store,lockTtlMs}', 'App.cron.store.{incr,atomic}'], kind: 'basic', name: 'ticks, runs at start, reports errors, one tick per lock, ends with stop()' }, async (t) => {
  const { memoryStore } = await t.load('store');
  let ticks = 0; let now = 0; let a = 0; let b = 0; const errors: string[] = [];
  const store = memoryStore();
  const ttls: number[] = [];
  const spy = { ...store, atomic: true, incr: (k: string, ttl: number) => { ttls.push(ttl); return store.incr(k, ttl); } };
  const one = new t.App().cron('tick', 10, () => { ticks++; }).cron('now', 1e6, () => { now++; }, { runOnStart: true })
    .cron('err', 10, () => { throw new Error('job'); }, { onError: (e: any) => { errors.push(e.message); } })
    .cron('shared', 1e6, () => { a++; }, { store: spy, lockTtlMs: 5000, runOnStart: true });
  const two = new t.App().cron('shared', 1e6, () => { b++; }, { store: spy, lockTtlMs: 5000, runOnStart: true });
  t.cleanup(() => one.stop(true)); t.cleanup(() => two.stop(true));
  await until(() => ticks >= 2 && now === 1 && errors.length > 0 && ttls.length === 2);
  await sleep(5);
  is(errors[0], 'job');
  is(a + b, 1);
  eq(ttls, [5000, 5000]);
  await one.stop();
  const at = ticks;
  await sleep(40);
  is(ticks, at);
  await failsWith(() => new t.App().cron('x', 1000, () => {}, { store: { ...store, atomic: false } }), /atomic/i);
});
main({ covers: ['App.cron()', 'App.cron.timezone'], kind: 'basic', name: 'a cron text runs at its times in the time zone' }, async (t) => {
  const now = Date.now;
  t.cleanup(() => { Date.now = now; });
  const runs: string[] = [];
  // 200 ms before 9:00 on a Monday in Laos
  const ahead = Date.UTC(2026, 11, 28, 2) - 200 - now();
  Date.now = () => now() + ahead;
  const app = new t.App()
    .cron('monday', '0 9 * * 1', () => { runs.push('monday'); }, { timezone: 'Asia/Vientiane' })
    .cron('utc', '0 9 * * 1', () => { runs.push('utc'); }, { timezone: 'UTC' })
    .cron('tuesday', '0 9 * * TUE', () => { runs.push('tuesday'); }, { timezone: 'Asia/Vientiane' });
  t.cleanup(() => app.stop(true));
  await until(() => runs.length > 0);
  await sleep(50);
  eq(runs, ['monday']);
});
main({ covers: ['App.cron()', 'App.cron.timezone'], kind: 'wrong-input', name: 'a wrong cron text or time zone is refused' }, async (t) => {
  const start = (when: any, timezone?: any) => { const app = new t.App(); t.cleanup(() => app.stop(true)); app.cron('x', when, () => {}, { timezone }); };
  await each(['5', '', '* * * *', '* * * * * *', '60 * * * *', '0 0 30 2 *', '5-1 * * * *', '*/0 * * * *'], (v) => failsWith(() => start(v), /cron\("x"\)/));
  await each(['', 'Asia/Nope', 7, {}, null], (v) => failsWith(() => start('@daily', v), /timezone/));
});
main({ covers: ['App.cron()', 'App.cron.{store,onError}'], kind: 'wrong-input', name: 'intervals that would run all the time are refused; an onError that throws is contained' }, async (t) => {
  await each([0, -1, NaN, Infinity, undefined, null, {}], (v) => failsWith(() => { const app = new t.App(); t.cleanup(() => app.stop(true)); app.cron('x', v as any, () => {}); }, /positive/));
  const lines = capture(t, 'error');
  const app = new t.App().cron('x', 1e6, () => { throw new Error('a'); }, { runOnStart: true, onError: () => { throw new Error('b'); } });
  t.cleanup(() => app.stop(true));
  await until(() => lines.length > 0);
});
main({ covers: ['App.{onStart,onStop,onDrain,drain,stop}()', 'App.shutdownSignal', 'App.{listen,compile}()'], kind: 'basic', name: 'start and stop hooks in order; stop() closes the port' }, async (t) => {
  const log: string[] = [];
  const app = new t.App().onStart(() => { log.push('start'); }).onDrain(() => { log.push(`drain ${app.shutdownSignal.aborted}`); }).onStop(() => { log.push('stop'); }).get('/', () => 'up');
  app.compile();
  is(app.shutdownSignal.aborted, false);
  const url = await t.serve(app);
  await until(() => log.length === 1);
  is(await (await fetch(url)).text(), 'up');
  await app.stop(true);
  eq(log, ['start', 'drain true', 'stop']);
  await failsWith(() => fetch(url), /./);
  const other = new t.App().onDrain(() => { log.push('drain2'); }).get('/', () => 'x');
  await t.serve(other);
  await other.drain();
  ok(log.includes('drain2') && other.shutdownSignal.aborted);
});
main({ covers: ['App.{onStop,onDrain,stop,drain}()'], kind: 'wrong-input', name: 'a failing hook does not keep stop() from ending; stop() twice and before listen()' }, async (t) => {
  capture(t, 'error');
  let last = 0;
  const app = new t.App().onDrain(() => { throw new Error('d'); }).onStop(() => { throw new Error('s'); }).onStop(() => { last++; }).get('/', () => 1);
  await t.serve(app);
  await Promise.all([app.stop(true), app.stop(true)]);
  is(last, 1);
  await new t.App().stop();
  await new t.App().drain();
});

const tlsGet = (url: string): Promise<{ status: number; body: string }> => new Promise((done, no) => {
  https.get(url, { rejectUnauthorized: false, agent: false }, (r) => { let body = ''; r.on('data', (d) => { body += d; }); r.on('end', () => done({ status: r.statusCode!, body })); }).on('error', no);
});
main({ covers: ['App.listen()', 'App.listen.{maxRequestBodySize,trustProxy,engine}'], kind: 'basic', name: 'listen options take effect on a real server' }, async (t) => {
  const app = new t.App().post('/', async (c: any) => (await c.rawText()).length).get('/', (c: any) => c.ip);
  const url = await t.serve(app, { maxRequestBodySize: 1000, trustProxy: true, engine: 'http' });
  is(await (await fetch(url, { method: 'POST', body: 'x'.repeat(900) })).text(), '900');
  let status = 0;
  try { status = (await fetch(url, { method: 'POST', body: 'x'.repeat(5000) })).status; } catch { status = 413; /* the server closed the connection */ }
  is(status, 413);
  is(await (await fetch(url, { headers: { 'x-forwarded-for': '5.6.7.8' } })).text(), '5.6.7.8');
  is(await (await fetch(await t.serve(new t.App().get('/', (c: any) => c.ip)), { headers: { 'x-forwarded-for': '5.6.7.8' } })).text(), '127.0.0.1');
});
main({ covers: ['App.listen()', 'App.listen.{maxRequestBodySize,trustProxy,idleTimeout,wsMaxPayloadLength}'], kind: 'wrong-input', name: 'wrong listen options are refused or the server still answers' }, async (t) => {
  for (const o of ['maxRequestBodySize', 'trustProxy', 'idleTimeout', 'wsMaxPayloadLength']) await each([undefined, null, 0, '', NaN, LAO], async (v) => {
    const app = new t.App().get('/', () => 'ok');
    let url: string;
    try { url = await t.serve(app, { [o]: v }); } catch (e) { ok(e instanceof Error); return; }
    ok((await fetch(url)).status < 500);
    await app.stop(true);
  });
});
/** Bun before 1.4.4 refuses every client without a certificate when `ca` is set, also in plain `Bun.serve()`. */
const takesCa = !process.versions.bun || Bun.semver.satisfies(process.versions.bun, '>=1.4.4');
const ca = (value: string): { ca?: string } => (takesCa ? { ca: value } : {});
main({ covers: ['App.listen.tls', 'App.listen.tls.{key,cert,keyFileName,certFileName,passphrase,ca}'], kind: 'basic', name: 'TLS from PEM text, bytes and files, with a passphrase and a CA' }, async (t) => {
  const { key, cert } = makeCertificate();
  const locked = makeCertificate('ລະຫັດ');
  const dir = t.tmp();
  writeFileSync(join(dir, 'k.pem'), key);
  writeFileSync(join(dir, 'c.pem'), cert);
  const files = { keyFileName: join(dir, 'k.pem'), certFileName: join(dir, 'c.pem') };
  await each([{ key, cert }, { key: Buffer.from(key), cert: Buffer.from(cert), ...ca(cert) }, { key: files.keyFileName, cert: files.certFileName, ...ca(files.certFileName) }, files, { ...locked, passphrase: 'ລະຫັດ' }], async (tls: any) => {
    const app = new t.App().get('/', () => 'safe');
    eq(await tlsGet(await t.serve(app, { tls })), { status: 200, body: 'safe' });
    await app.stop(true);
  });
});
main({ covers: ['App.listen.tls', 'App.listen.tls.{key,cert,passphrase}'], kind: 'wrong-input', name: 'a broken certificate setup never starts a server that speaks plain HTTP' }, async (t) => {
  const { key, cert } = makeCertificate();
  await each<any>([{ key }, { cert }, { key: 'x', cert: 'y' }, { key: '/no/such/key', cert }, { ...makeCertificate('secret'), passphrase: 'wrong' }], async (tls) => {
    const app = new t.App().get('/', () => 'plain');
    t.cleanup(() => app.stop(true));
    let url = '';
    try { url = await t.serve(app, { tls }); } catch { return; }
    let body = '';
    try { body = await (await fetch(url.replace('https', 'http'), { signal: AbortSignal.timeout(1000) })).text(); } catch {}
    ok(body !== 'plain', 'the server answers over plain HTTP');
  });
});

main({ covers: ['App.listen.tls.{key,cert}'], kind: 'wrong-input', name: 'tls with undefined key and cert does not start plain HTTP', runtimes: ['bun'] }, async (t) => {
  const app = new t.App().get('/', () => 'plain');
  let url: string;
  try { url = await t.serve(app, { tls: { key: undefined, cert: undefined } }); } catch { return; }
  is(await fetch(url.replace('https', 'http')).then((r) => r.text(), () => 'refused'), 'refused');
});

/** Starts a small program that uses the build, for things that need their own process. */
const program = (t: Tools, code: string): { lines: string[]; exited: Promise<number | null>; kill(signal?: NodeJS.Signals): void } => {
  const file = join(t.tmp(), 'app.mjs');
  const url = pathToFileURL(moduleFiles(t.root)['']!.js).href;
  writeFileSync(file, `import * as lib from ${JSON.stringify(url)};\n${code}`);
  const p = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines: string[] = [];
  p.stdout.on('data', (d) => { lines.push(...String(d).split('\n').filter(Boolean)); });
  t.cleanup(() => { p.kill('SIGKILL'); });
  return { lines, exited: new Promise((r) => p.on('exit', r)), kill: (s = 'SIGTERM') => { p.kill(s); } };
};
main({ covers: ['App.listenCluster()', 'App.listenCluster.{maxRequestBodySize,trustProxy,engine,tls,drainTimeoutMs}', 'App.listenCluster.tls.{key,cert,keyFileName,certFileName,passphrase,ca}'], kind: 'basic', name: 'two processes answer with the listen options, and stop() ends them in time' }, async (t) => {
  const port = 12_000 + Math.floor(Math.random() * 20_000);
  const locked = makeCertificate('pw');
  const dir = t.tmp();
  writeFileSync(join(dir, 'k.pem'), locked.key);
  writeFileSync(join(dir, 'c.pem'), locked.cert);
  const files = { keyFileName: join(dir, 'k.pem'), certFileName: join(dir, 'c.pem') };
  // Two runs together use every name; the second has one worker, so that no port is shared
  const start = (p: number, workers: number, tls: any) => program(t, `
    import cluster from 'node:cluster';
    const inWorker = cluster.isWorker || !!process.env.BARE_CLUSTER_LINK;
    const app = new lib.BareJS().get('/', (c) => c.ip).get('/slow', () => (inWorker ? new Promise(() => {}) : 'primary')).post('/', async (c) => (await c.rawText()).length);
    const h = await app.listenCluster(${p}, ${workers}, '127.0.0.1', ${JSON.stringify({ maxRequestBodySize: 1000, trustProxy: true, engine: 'http', drainTimeoutMs: 300, tls })});
    if (!inWorker) {
      console.log('workers ' + h.workers);
      process.on('SIGUSR2', async () => { await h.stop(); console.log('stopped'); process.exit(0); });
    }`);
  const ask = (p: number, init: { method?: string; path?: string; headers?: any; body?: string } = {}): Promise<string> => new Promise((done, no) => {
    const r = https.request({ port: p, host: '127.0.0.1', rejectUnauthorized: false, agent: false, method: init.method, path: init.path, headers: init.headers }, (res) => {
      let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => done(`${res.statusCode} ${b}`));
    });
    r.on('error', no); r.end(init.body);
  });
  const two = start(port, 2, { ...locked, passphrase: 'pw', ...ca(locked.cert) });
  const one = start(port + 1, 1, { ...files, passphrase: 'pw' });
  for (const [p, run, n] of [[port, two, 2], [port + 1, one, 1]] as const) {
    await until(() => run.lines.includes(`workers ${n}`), 8000);
    await until(() => ask(p).then(() => true, () => false), 8000);
    is(await ask(p, { headers: { 'x-forwarded-for': '9.9.9.9' } }), '200 9.9.9.9');
    is(await ask(p, { method: 'POST', body: 'x'.repeat(900) }), '200 900');
    ok(/^413|ECONNRESET|EPIPE|socket/.test(await ask(p, { method: 'POST', body: 'x'.repeat(5000) }).catch((e) => String(e.code ?? e.message))));
  }
  // A request that never ends, in a worker: on Bun the first process answers requests too
  await until(async () => (await Promise.race([ask(port, { path: '/slow' }).catch(() => ''), sleep(150)])) === undefined, 10_000);
  const at = Date.now();
  two.kill('SIGUSR2');
  await until(() => two.lines.includes('stopped'), 8000);
  ok(Date.now() - at < 4000, `stop() took ${Date.now() - at} ms`);
});
/** Everything is made on the first request, so the workers can only find each other's state by its name. */
main({ covers: ['App.listenCluster()', 'App.cron.perWorker', 'rateLimit.{perWorker,name}', 'idempotency.name', 'store/memoryStore.{perWorker,name}', 'memory/memoryDriver.{perWorker,name}'], kind: 'basic', name: 'workers share state by name, perWorker keeps it apart' }, async (t) => {
  const port = 12_000 + Math.floor(Math.random() * 20_000);
  const urls = Object.fromEntries(['store', 'memory'].map((m) => [m, pathToFileURL(moduleFiles(t.root)[m]!.js).href]));
  const run = program(t, `
    const { memoryStore } = await import(${JSON.stringify(urls.store)});
    const { memoryDriver } = await import(${JSON.stringify(urls.memory)});
    const pid = process.pid;
    const lazy = (make) => { let m; return (c, next) => (m ??= make())(c, next); };
    const once = (make) => { let v; return () => (v ??= make()); };
    const key = () => 'k';
    const app = new lib.BareJS();
    app.get('/pid', () => String(pid));
    app.get('/rate', lazy(() => lib.rateLimit({ max: 5, name: 'r', keyGenerator: key })), () => String(pid));
    app.get('/rate-own', lazy(() => lib.rateLimit({ max: 5, perWorker: true, keyGenerator: key })), () => String(pid));
    app.post('/pay', lazy(() => lib.idempotency({ name: 'i' })), () => ({ pid }));
    for (const [path, options] of [['', { name: 's' }], ['-own', { perWorker: true }]]) {
      const store = once(() => memoryStore(options));
      const driver = once(() => memoryDriver(options));
      const scope = { tenantId: 't', userId: 'u', namespace: 'n' };
      app.get('/count' + path, async () => String((await store().incr('n', 60_000)).count));
      app.get('/save' + path, async () => { await driver().put({ ...scope, id: String(pid), content: 'x', tags: [], links: [], createdAt: 1, updatedAt: 1 }); return String((await driver().list(scope)).length); });
    }
    app.cron('own', 40, () => { console.log('cron ' + pid); }, { perWorker: true });
    await app.listenCluster(${port}, 3, '127.0.0.1', ${JSON.stringify(t.runtime === 'node' ? { engine: 'http' } : {})});`);
  const ask = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path}`, { ...init, headers: { connection: 'close', ...init.headers } });
  const many = async (path: string, n: number, init?: RequestInit) => Promise.all(Array.from({ length: n }, async () => { const r = await ask(path, init); return { status: r.status, text: await r.text() }; }));
  const pids = new Set<string>();
  await until(async () => { for (const r of await many('/pid', 10).catch(() => [])) pids.add(r.text); return pids.size >= 3; }, 10_000);
  const allowed = (rs: Array<{ status: number }>) => rs.filter((r) => r.status === 200).length;
  is(allowed(await many('/rate', 60)), 5);
  const own = allowed(await many('/rate-own', 60));
  ok(own > 5 && own <= 5 * pids.size, `perWorker let ${own} requests through`);
  const pay = { method: 'POST', headers: { 'idempotency-key': 'one' } };
  const first = (await many('/pay', 1, pay))[0]!;
  is(new Set((await many('/pay', 30, pay)).map((r) => r.text)).size, 1);
  ok((await many('/pay', 1, pay))[0]!.text === first.text);
  const top = async (path: string) => Math.max(...(await many(path, 40)).map((r) => Number(r.text)));
  is(await top('/count'), 40);
  ok(await top('/count-own') < 40);
  is(await top('/save'), pids.size);
  is(await top('/save-own'), 1);
  await until(() => new Set(run.lines.filter((l) => l.startsWith('cron '))).size >= 3, 5000);
});
main({ covers: ['App.listenCluster()'], kind: 'wrong-input', name: 'zero or negative workers mean one' }, async (t) => {
  for (const n of [0, -3]) {
    const app = new t.App().get('/', () => 'x');
    t.cleanup(() => app.stop(true));
    const h = await app.listenCluster(0, n, '127.0.0.1', t.runtime === 'node' ? { engine: 'http' } : {});
    is(h.workers, 1);
    await h.stop();
  }
});

checksOf('')({ covers: ['BareRouter', 'BareRouter.{get,post,put,patch,delete,options,head,all,group,route,use,listRoutes,findRouteIssues}()', 'BareRouter.{prefix,groupMiddleware,routes,pluginName,pluginSeed}'], kind: 'basic', name: 'a router collects routes and works when it is mounted' }, async (t) => {
  const { BareRouter, BareJS } = t.lib;
  const mw = (c: any, next: any) => { c.setHeader('x-mw', '1'); return next(); };
  const r = new BareRouter('/r', [mw]);
  eq([r.prefix, r.groupMiddleware.length], ['/r', 1]);
  for (const m of METHODS) r[m]('/one', (c: any) => { c.setHeader('x-route', m); return m; });
  r.all('/any', () => 'any').group('/g', (g: any) => { g.get('/a', () => 'ga'); }).route('/sub', new BareRouter().get('/s', () => 'sub'));
  r.use((c: any, next: any) => { c.setHeader('x-late', '1'); return next(); }).get('/late', () => 'late');
  ok(r.routes.length >= 11 && r.listRoutes().some((x: any) => x.method === 'GET' && x.path === '/r/one'));
  eq(r.findRouteIssues(), []);
  r.pluginName = 'router'; r.pluginSeed = 1;
  const app = new BareJS().route('/v', r);
  for (const m of METHODS) { const res = await app.request('/v/r/one', { method: m.toUpperCase() }); eq([res.status, res.headers.get('x-route'), res.headers.get('x-mw')], [200, m, '1']); }
  is(await (await app.request('/v/r/any', { method: 'PATCH' })).text(), 'any');
  is(await (await app.request('/v/r/g/a')).text(), 'ga');
  is(await (await app.request('/v/r/sub/s')).text(), 'sub');
  is((await app.request('/v/r/late')).headers.get('x-late'), '1');
  is((await app.request('/v/r/one')).headers.get('x-late'), null);
  // The same named router is installed once
  eq(new BareJS().use(r).use(r).listRoutes().length, r.listRoutes().length);
});
checksOf('')({ covers: ['BareRouter', 'BareRouter.{get,post,put,patch,delete,options,head,all,group,route,use}()'], kind: 'wrong-input', name: 'missing handlers and routers are refused' }, async (t) => {
  const R = t.lib.BareRouter;
  for (const m of [...METHODS, 'all', 'group', 'route']) await each([undefined, null, 1, 'x'], (v) => failsWith(() => new R()[m]('/', v), /./));
  await each([undefined, null, 1, 'x'], (v) => failsWith(() => new R().use(v), /./));
});
main({ covers: ['App.{groupMiddleware,routes}'], kind: 'basic', name: 'the registered routes and middleware can be read' }, (t) => {
  const app = new t.App().use((_: any, n: any) => n()).get('/a', () => 1);
  eq([app.groupMiddleware.length, app.routes.length, app.routes[0].method, app.routes[0].path], [1, 1, 'GET', '/a']);
});

// ── WebSocket ───────────────────────────────────────────────────────────────

const socket = async (t: Tools, url: string): Promise<{ ws: WebSocket; got: any[]; closed: any[]; opened: Promise<boolean> }> => {
  const ws = new WebSocket(url.replace('http', 'ws'));
  const got: any[] = []; const closed: any[] = [];
  ws.onmessage = (e) => { got.push(e.data); };
  t.cleanup(() => ws.close());
  const opened = new Promise<boolean>((r) => { ws.onopen = () => r(true); ws.onclose = (e) => { closed.push([e.code, e.reason]); r(false); }; ws.onerror = () => r(false); });
  return { ws, got, closed, opened };
};
main({ covers: ['App.ws()', 'App.ws.{open,message,close,body,query,headers,response,allowedOrigins,onValidationError}'], kind: 'basic', name: 'open, typed messages, pub/sub, close, upgrade checks and origins on a real server' }, async (t) => {
  const { Type } = t.lib;
  const log: any[] = [];
  const app = new t.App().ws('/ws/:room', {
    query: Type.Object({ v: Type.Integer() }), headers: Type.Object({ 'sec-websocket-version': Type.String() }), body: Type.Object({ text: Type.String({ minLength: 1 }) }), response: Type.Object({ echo: Type.String() }),
    allowedOrigins: ['https://ok.test'], onValidationError: (ws: any) => { ws.send('bad'); },
    open: (ws: any) => { ws.subscribe(ws.data.params.room); log.push(['open', ws.data.params.room]); },
    message: (ws: any, m: any) => { ws.send(JSON.stringify({ echo: m.text })); ws.publish(ws.data.params.room, `to others: ${m.text}`); },
    close: (_: any, code: number, reason: string) => { log.push(['close', code, reason]); }
  });
  const url = await t.serve(app);
  const a = await socket(t, `${url}/ws/r?v=1`);
  const b = await socket(t, `${url}/ws/r?v=1`);
  ok(await a.opened && await b.opened);
  a.ws.send(JSON.stringify({ text: LAO }));
  await until(() => a.got.length === 1 && b.got.length === 1);
  eq([JSON.parse(a.got[0]), b.got[0]], [{ echo: LAO }, `to others: ${LAO}`]);
  a.ws.send(JSON.stringify({ text: '' }));
  a.ws.send('not json');
  await until(() => a.got.length === 3);
  eq(a.got.slice(1), ['bad', 'bad']);
  a.ws.close(4001, 'bye');
  await until(() => log.some((l) => l[0] === 'close'));
  eq(log.find((l) => l[0] === 'close'), ['close', 4001, 'bye']);
  is(await (await socket(t, `${url}/ws/r?v=x`)).opened, false);
  const port = Number(new URL(url).port);
  const upgrade = async (origin: string) => (await exchange(port, [wsHandshake('/ws/r?v=1', [['Origin', origin]])], [], { ms: 400 })).data.toString('latin1').slice(9, 12);
  is(await upgrade('https://ok.test'), '101');
  is(await upgrade('https://evil.test'), '403');
});
main({ covers: ['App.ws.drain'], kind: 'basic', name: 'drain() is called when a slow reader has caught up' }, async (t) => {
  let drained = 0;
  const app = new t.App().ws('/', { open(ws: any) { for (let i = 0; i < 6; i++) ws.send('x'.repeat(1 << 20)); }, message() {}, drain() { drained++; } });
  const { ws, got, opened } = await socket(t, await t.serve(app));
  ok(await opened);
  await until(() => got.length === 6);
  await until(() => drained > 0);
  ws.close();
});
main({ covers: ['App.ws()', 'App.ws.{open,message,close,body}'], kind: 'wrong-input', name: 'a callback that throws ends its own socket only; strange messages are refused' }, async (t) => {
  capture(t, 'error');
  const app = new t.App().ws('/boom', { message() { throw new Error('x'); } }).ws('/echo', { message(ws: any, m: any) { ws.send(m); } }).ws('/typed', { body: t.lib.Type.Object({ a: t.lib.Type.Number() }), message(ws: any) { ws.send('ok'); } });
  const url = await t.serve(app);
  const boom = await socket(t, `${url}/boom`);
  await boom.opened;
  boom.ws.send('x');
  await until(() => boom.closed.length > 0);
  is(boom.closed[0][0], 1011);
  const echo = await socket(t, `${url}/echo`);
  await echo.opened;
  const texts = TEXTS.filter((x) => x !== '\ud800');
  for (const s of texts) echo.ws.send(s);
  await until(() => echo.got.length === texts.length);
  eq(echo.got, texts);
  const typed = await socket(t, `${url}/typed`);
  await typed.opened;
  for (const s of TEXTS) if (typed.ws.readyState === 1) typed.ws.send(s);
  await sleep(50);
  ok(!typed.got.includes('ok'));
  is(await (await socket(t, `${url}/none`)).opened, false);
});
main({ covers: ['App.listen.idleTimeout'], kind: 'basic', runtimes: ['bun'], name: 'a quiet connection is closed (Bun looks every 4 s, its default is 10 s)' }, async (t) => {
  const url = await t.serve(new t.App().get('/', () => 1), { idleTimeout: 1 });
  const start = Date.now();
  await new Promise<void>((done, fail) => { const c = connect(Number(new URL(url).port), '127.0.0.1', () => c.write('GET / HTTP/1.1\r\nhost: x\r\n\r\n')); c.on('data', () => {}).on('close', () => done()).on('error', fail); });
  ok(Date.now() - start < 9000);
});
