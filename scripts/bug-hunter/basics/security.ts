/** Security middleware of `barejs` and `barejs/edge`, tokens, passwords and schema validation. */
import { generateKeyPairSync } from 'node:crypto';
import { z } from 'zod';
import { EMOJI, LAO, TEXTS, WRONG, capture, checksOf, each, eq, failsWith, headerText, is, jsonInit, ok, sleep, through, until, wrongOptions } from './lib.ts';

const main = checksOf('');
const both = checksOf('', 'edge');
const h = (headers: Record<string, string>, method = 'GET', body?: string): RequestInit => ({ method, headers, body });
const OK = 'https://ok.test';
const EVIL = 'https://evil.test';
const sendable = TEXTS.filter((s) => s !== '\ud800');

// ── CORS and CSRF ───────────────────────────────────────────────────────────
both({ covers: ['cors', 'cors.{origin,methods,credentials,allowedHeaders,exposedHeaders,maxAge}'], kind: 'basic', name: 'every option shows up in the preflight or the answer' }, async (t) => {
  const { cors } = t.lib;
  const any = await through(t, cors(), h({ origin: EVIL }));
  eq([any.status, any.headers.get('access-control-allow-origin'), any.headers.get('access-control-allow-credentials')], [200, '*', null]);
  const o = { origin: [OK], methods: ['GET', 'PURGE'], credentials: true, allowedHeaders: ['X-One', 'X-Two'], exposedHeaders: 'X-Three', maxAge: 77 };
  const pre = await through(t, cors(o), h({ origin: OK, 'access-control-request-method': 'PURGE' }, 'OPTIONS'));
  eq([pre.status, ...['allow-origin', 'allow-methods', 'allow-headers', 'allow-credentials', 'max-age'].map((n) => pre.headers.get(`access-control-${n}`))], [204, OK, 'GET,PURGE', 'X-One, X-Two', 'true', '77']);
  const res = await through(t, cors(o), h({ origin: OK }));
  eq([res.headers.get('access-control-allow-origin'), res.headers.get('access-control-allow-credentials'), res.headers.get('access-control-expose-headers'), res.headers.get('vary')], [OK, 'true', 'X-Three', 'Origin']);
  for (const origin of [OK, [OK], /^https:\/\/ok\.test$/, (x: string) => x === OK]) {
    const m = cors({ origin, credentials: true });
    is((await through(t, m, h({ origin: OK }))).headers.get('access-control-allow-origin'), OK);
    ok((await through(t, m, h({ origin: EVIL }))).headers.get('access-control-allow-origin') !== EVIL);
  }
});
both({ covers: ['cors', 'cors.{origin,methods,credentials,allowedHeaders,exposedHeaders,maxAge}'], kind: 'wrong-input', name: 'wrong options and origins never allow a foreign origin with credentials' }, async (t) => {
  for (const o of ['origin', 'methods', 'credentials', 'allowedHeaders', 'exposedHeaders', 'maxAge']) await each(WRONG, async (v) => {
    let r: Response;
    // A function that returns nothing allows nobody
    try { r = await through(t, t.lib.cors({ origin: [OK], credentials: true, [o]: v }), h({ origin: EVIL })); } catch (e) { ok(e instanceof Error); return; }
    ok(!(r.headers.get('access-control-allow-origin') === EVIL), `${o} allows the foreign origin`);
    ok(!(r.headers.get('access-control-allow-origin') === '*' && r.headers.get('access-control-allow-credentials')));
  });
  await each(sendable, async (s) => { const r = await through(t, t.lib.cors({ origin: [OK] }), h({ origin: headerText(s) })); eq([r.status, r.headers.get('access-control-allow-origin')], [200, null]); });
});
both({ covers: ['csrf', 'csrf.{allowedOrigins,ignoreMethods,cookieName,headerName,requireToken,allowMissingOrigin}'], kind: 'basic', name: 'own origin passes, others get 403, each option' }, async (t) => {
  const { csrf } = t.lib;
  const post = async (o: any, headers: Record<string, string>, method = 'POST') => (await through(t, csrf(o), h({ host: 'localhost', ...headers }, method))).status;
  is(await post({}, { origin: 'http://localhost' }), 200);
  is(await post({}, { origin: EVIL }), 403);
  is(await post({}, { referer: `${EVIL}/x` }), 403);
  is(await post({}, {}), 403);
  is(await post({ allowMissingOrigin: true }, {}), 200);
  is(await post({}, { origin: EVIL }, 'GET'), 200);
  is(await post({ allowedOrigins: [OK] }, { origin: OK }), 200);
  is(await post({ ignoreMethods: ['POST'] }, { origin: EVIL }), 200);
  is(await post({ ignoreMethods: [] }, { origin: EVIL }, 'GET'), 403);
  const o = { requireToken: true, cookieName: 'tk', headerName: 'X-Tk' };
  const own = { origin: 'http://localhost' };
  is(await post(o, own), 403);
  is(await post(o, { ...own, cookie: 'tk=abc', 'x-tk': 'abc' }), 200);
  is(await post(o, { ...own, cookie: 'tk=abc', 'x-tk': 'abd' }), 403);
  is(await post({ requireToken: true }, { ...own, cookie: 'csrf_token=a', 'x-csrf-token': 'a' }), 200);
});
both({ covers: ['csrf', 'csrf.{allowedOrigins,ignoreMethods,cookieName,headerName,requireToken,allowMissingOrigin}'], kind: 'wrong-input', name: 'wrong options and header text never let a foreign origin in' }, async (t) => {
  for (const o of ['allowedOrigins', 'ignoreMethods', 'cookieName', 'headerName', 'requireToken', 'allowMissingOrigin']) await each(WRONG, async (v) => {
    let r: Response;
    try { r = await through(t, t.lib.csrf({ [o]: v }), h({ host: 'localhost', origin: EVIL }, 'POST')); } catch (e) { ok(e instanceof Error); return; }
    ok(r.status >= 400, `${o}: ${r.status}`);
  });
  await each(sendable, async (s) => {
    const r = await through(t, t.lib.csrf(), h({ host: 'localhost', origin: headerText(s) || 'x' }, 'POST'));
    is(r.status, 403);
    ok((await through(t, t.lib.csrf({ requireToken: true }), h({ origin: 'http://localhost', cookie: `csrf_token=${encodeURIComponent(s)}`, 'x-csrf-token': 'y' }, 'POST'))).status === 403);
  });
});

// ── Headers, limits, time ───────────────────────────────────────────────────
const SECURITY = { contentSecurityPolicy: 'content-security-policy', frameOptions: 'x-frame-options', hsts: 'strict-transport-security', referrerPolicy: 'referrer-policy', noSniff: 'x-content-type-options', permissionsPolicy: 'permissions-policy', crossOriginOpenerPolicy: 'cross-origin-opener-policy', crossOriginResourcePolicy: 'cross-origin-resource-policy' };
both({ covers: ['securityHeaders', `securityHeaders.{${Object.keys(SECURITY)}}`], kind: 'basic', name: 'documented defaults, own values, and false' }, async (t) => {
  const get = async (o: any, name: string) => (await through(t, t.lib.securityHeaders(o))).headers.get(name);
  const defaults: Record<string, string | null> = {
    contentSecurityPolicy: null, frameOptions: 'DENY', hsts: 'max-age=31536000; includeSubDomains', referrerPolicy: 'strict-origin-when-cross-origin', noSniff: 'nosniff',
    permissionsPolicy: 'geolocation=(), microphone=(), camera=()', crossOriginOpenerPolicy: 'same-origin-allow-popups', crossOriginResourcePolicy: null
  };
  const own: Record<string, any> = { contentSecurityPolicy: "default-src 'self'", frameOptions: 'SAMEORIGIN', hsts: 'max-age=1', referrerPolicy: 'no-referrer', permissionsPolicy: 'usb=()', crossOriginOpenerPolicy: 'same-origin', crossOriginResourcePolicy: 'same-site' };
  for (const [o, name] of Object.entries(SECURITY)) {
    is(await get({}, name), defaults[o]!, o);
    is(await get({ [o]: false }, name), null, `${o}: false`);
    if (own[o]) is(await get({ [o]: own[o] }, name), own[o]);
  }
  is(await get({ contentSecurityPolicy: 'strict-api' }, 'content-security-policy'), "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  // Also on a Response of the handler and on a 404
  is((await through(t, t.lib.securityHeaders(), {}, () => new Response('x'))).headers.get('x-frame-options'), 'DENY');
  is((await new t.App().use(t.lib.securityHeaders()).get('/', () => 1).request('/none')).headers.get('x-frame-options'), 'DENY');
});
both({ covers: ['securityHeaders', `securityHeaders.{${Object.keys(SECURITY)}}`], kind: 'wrong-input', name: 'wrong values answer or are refused' }, (t) => wrongOptions(Object.keys(SECURITY), (o) => through(t, t.lib.securityHeaders(o)), { allow: [500] }));

both({ covers: ['rateLimit', 'rateLimit.{windowMs,max,message,keyGenerator,maxEntries,store}'], kind: 'basic', name: 'counts per key in a window, 429 with Retry-After, own store' }, async (t) => {
  const { rateLimit } = t.lib;
  const app = new t.App().use(rateLimit({ max: 2, windowMs: 150, message: LAO, keyGenerator: (c: any) => c.req.headers.get('x-k') ?? 'none' })).get('/', () => 'ok');
  const hit = (k: string) => app.request('/', { headers: { 'x-k': k } });
  const first = await hit('a');
  eq([first.status, first.headers.get('x-ratelimit-limit'), first.headers.get('x-ratelimit-remaining')], [200, '2', '1']);
  is((await hit('a')).status, 200);
  const no = await hit('a');
  eq([no.status, no.headers.get('retry-after'), (await no.json() as any).message], [429, '1', LAO]);
  is((await hit('b')).status, 200);
  await sleep(170);
  is((await hit('a')).status, 200);
  const keys: any[] = [];
  const store = { increment: async (k: string, ms: number) => { keys.push([k, ms]); return { count: 9, resetAt: Date.now() + 1000 }; } };
  is((await through(t, rateLimit({ max: 5, windowMs: 1234, store, keyGenerator: () => 'K' }))).status, 429);
  eq(keys, [['K', 1234]]);
  // A full table forgets the oldest client that is not limited, and never one that is
  const small = new t.App().use(rateLimit({ max: 1, windowMs: 60_000, maxEntries: 2, keyGenerator: (c: any) => c.req.headers.get('x-k')! })).get('/', () => 'ok');
  const s = async (k: string) => (await small.request('/', { headers: { 'x-k': k } })).status;
  eq([await s('a'), await s('a'), await s('b'), await s('c'), await s('d'), await s('a')], [200, 429, 200, 200, 200, 429]);
});
both({ covers: ['rateLimit', 'rateLimit.{windowMs,max,message,keyGenerator,maxEntries,store}'], kind: 'wrong-input', name: 'zero means none; strange options and keys answer or are refused' }, async (t) => {
  is((await through(t, t.lib.rateLimit({ max: 0 }))).status, 429);
  await wrongOptions(['windowMs', 'message', 'maxEntries'], (o) => through(t, t.lib.rateLimit(o)));
  await each(sendable, async (k) => { const app = new t.App().use(t.lib.rateLimit({ max: 1, keyGenerator: () => k })).get('/', () => 1); eq([(await app.request('/')).status, (await app.request('/')).status], [200, 429]); });
  capture(t, 'error');
  for (const store of [{ increment: async () => { throw new Error('down'); } }, {}]) ok((await through(t, t.lib.rateLimit({ store }))).status >= 500);
});
both({ covers: ['rateLimit.max'], kind: 'wrong-input', name: 'a limit that is not a number is refused or limits' }, async (t) => {
  let app: any;
  try { app = new t.App().use(t.lib.rateLimit({ max: Number(undefined), keyGenerator: () => 'k' })).get('/', () => 1); } catch { return; }
  let last = 0;
  for (let i = 0; i < 150; i++) last = (await app.request('/')).status;
  is(last, 429);
});
both({ covers: ['timeout', 'timeout.{status,message}'], kind: 'basic', name: 'a slow handler gets the answer in time, a fast one is untouched' }, async (t) => {
  const slow = () => sleep(400).then(() => 'late');
  const r = await through(t, t.lib.timeout(20), {}, slow);
  eq([r.status, (await r.json() as any).message], [408, 'Request Timeout']);
  const own = await through(t, t.lib.timeout(20, { status: 503, message: LAO }), {}, slow);
  eq([own.status, (await own.json() as any).message], [503, LAO]);
  is((await through(t, t.lib.timeout(500))).status, 200);
});
both({ covers: ['timeout', 'timeout.{status,message}'], kind: 'wrong-input', name: 'any number of milliseconds and wrong options end' }, async (t) => {
  await each([NaN, Infinity, 1e12, null, undefined, 'x'], async (ms: any) => is((await through(t, t.lib.timeout(ms), {}, async () => 'x')).status < 500, true));
  for (const ms of [0, -5]) is((await through(t, t.lib.timeout(ms), {}, () => sleep(100).then(() => 'x'))).status, 408);
  await wrongOptions(['message'], (o) => through(t, t.lib.timeout(1, o), {}, () => sleep(8)));
});
both({ covers: ['circuitBreaker', 'circuitBreaker.{failureThreshold,resetTimeoutMs,isFailure,onStateChange}'], kind: 'basic', name: 'opens after the failures, tries again after the wait, closes' }, async (t) => {
  capture(t, 'error');
  let status = 500; let calls = 0; const states: string[] = [];
  const app = new t.App().get('/', t.lib.circuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60, onStateChange: (a: string, b: string) => { states.push(`${a}>${b}`); } }), (c: any) => { calls++; return c.status(status).json({}); });
  const hit = async () => (await app.request('/')).status;
  eq([await hit(), await hit(), await hit()], [500, 500, 503]);
  is(calls, 2);
  await sleep(80);
  status = 200;
  eq([await hit(), await hit()], [200, 200]);
  eq(states, ['CLOSED>OPEN', 'OPEN>HALF_OPEN', 'HALF_OPEN>CLOSED']);
  const own = new t.App().get('/', t.lib.circuitBreaker({ failureThreshold: 1, isFailure: (r: any) => r?.status === 404 }), (c: any) => c.status(404).json({}));
  eq([(await own.request('/')).status, (await own.request('/')).status], [404, 503]);
});
both({ covers: ['circuitBreaker', 'circuitBreaker.{failureThreshold,resetTimeoutMs,isFailure,onStateChange}'], kind: 'wrong-input', name: 'client errors keep it closed; wrong options answer' }, async (t) => {
  const app = new t.App().get('/', t.lib.circuitBreaker({ failureThreshold: 1 }), (c: any) => c.status(400).json({}));
  eq([(await app.request('/')).status, (await app.request('/')).status], [400, 400]);
  await wrongOptions(['failureThreshold', 'resetTimeoutMs'], (o) => through(t, t.lib.circuitBreaker(o)));
  is((await through(t, t.lib.circuitBreaker({ failureThreshold: 1, onStateChange: () => { throw new Error('x'); } }), {}, (c: any) => c.status(500).json({}))).status, 500);
});

both({ covers: ['idempotency', 'idempotency.{headerName,ttlMs,maxKeys,store,keyScope,scopeCookies}'], kind: 'basic', name: 'replays the first answer; 422 for another body; 409 while running; scopes, limit and store' }, async (t) => {
  const make = (o: any = {}) => { let n = 0; const app = new t.App().post('/', t.lib.idempotency(o), async (c: any) => { if (c.req.headers.get('x-slow')) await sleep(60); return c.status(201).json({ n: ++n }); }); return async (key: string, headers: any = {}, body = '{}') => { const r = await app.request('/', jsonInit(body, { 'idempotency-key': key, ...headers })); return [r.status, (await r.json() as any).n, r.headers.get('x-idempotent-replayed')]; }; };
  const a = make();
  eq([await a('k'), await a('k'), await a('z')], [[201, 1, null], [201, 1, 'true'], [201, 2, null]]);
  is((await a('k', {}, '{"other":1}'))[0], 422);
  const running = a('s', { 'x-slow': '1' });
  await sleep(15);
  is((await a('s', { 'x-slow': '1' }))[0], 409);
  await running;
  eq((await a('k', { authorization: 'Bearer other' }))[1], 4);
  const named = make({ headerName: 'X-Key', ttlMs: 40 });
  eq([(await named('-', { 'x-key': 'k' }))[1], (await named('-', { 'x-key': 'k' }))[1]], [1, 1]);
  await sleep(60);
  is((await named('-', { 'x-key': 'k' }))[1], 2);
  const few = make({ maxKeys: 1 });
  eq([(await few('a'))[1], (await few('b'))[1], (await few('b'))[1], (await few('a'))[0]], [1, 2, 2, 409]);
  const scoped = make({ keyScope: (c: any) => c.req.headers.get('x-user')! });
  eq([(await scoped('k', { 'x-user': '1' }))[1], (await scoped('k', { 'x-user': '2' }))[1], (await scoped('k', { 'x-user': '1' }))[1]], [1, 2, 1]);
  const cookies = make({ scopeCookies: ['sid'] });
  eq([(await cookies('k', { cookie: 'sid=1; x=1' }))[1], (await cookies('k', { cookie: 'sid=1; x=2' }))[1], (await cookies('k', { cookie: 'sid=2' }))[1]], [1, 1, 2]);
  is((await a('c', { cookie: 'a=1' }))[0], 201);
  is((await a('c', { cookie: 'a=2' }))[0], 409);
  const { memoryStore, toIdempotencyStore } = await t.load('store');
  const store = toIdempotencyStore(memoryStore());
  const [one, two] = [make({ store }), make({ store })];
  eq([await one('k'), await two('k')], [[201, 1, null], [201, 1, 'true']]);
});
both({ covers: ['idempotency', 'idempotency.{headerName,ttlMs,maxKeys,store,keyScope,scopeCookies}'], kind: 'wrong-input', name: 'any key text is one key; wrong options answer; no key means no replay' }, async (t) => {
  let n = 0;
  const app = new t.App().post('/', t.lib.idempotency(), () => ({ n: ++n }));
  await each(sendable.map(headerText).filter((s) => s.trim()), async (key) => {
    const hit = async () => (await (await app.request('/', { method: 'POST', headers: { 'idempotency-key': key } })).json() as any).n;
    is(await hit(), await hit());
  });
  const before = n;
  await app.request('/', { method: 'POST' });
  await app.request('/', { method: 'POST', headers: { 'idempotency-key': ' ' } });
  is(n, before + 2);
  await wrongOptions(['headerName', 'ttlMs', 'maxKeys', 'scopeCookies'], (o) => through(t, t.lib.idempotency(o), h({ 'idempotency-key': 'k', cookie: 'a=1' }, 'POST')), { allow: [500] });
});
both({ covers: ['createSingleflight', 'createSingleflight().{do,size}()'], kind: 'basic', name: 'calls with one key share one run' }, async (t) => {
  const sf = t.lib.createSingleflight();
  let n = 0;
  const work = async () => { n++; await sleep(10); return LAO; };
  const all = [sf('k', work), sf('k', work), sf('z', work)];
  is(sf.size(), 2);
  const [a, b] = await Promise.all(all);
  eq([a.data, b.data, n, sf.size()], [LAO, LAO, 2, 0]);
  ok([a.shared, b.shared].includes(true));
  eq([await sf.do('k', work), n], [LAO, 3]);
});
both({ covers: ['createSingleflight', 'createSingleflight().{do,size}()'], kind: 'wrong-input', name: 'an error reaches every caller and is not kept; any key works' }, async (t) => {
  const sf = t.lib.createSingleflight();
  const bad = async () => { throw new Error('x'); };
  eq((await Promise.allSettled([sf('k', bad), sf.do('k', bad)])).map((r) => r.status), ['rejected', 'rejected']);
  is(sf.size(), 0);
  await failsWith(() => sf('k', () => { throw new Error('sync'); }), /sync/);
  is(sf.size(), 0);
  await each(TEXTS, async (k) => is(await sf.do(k, async () => k), k));
});

both({ covers: ['healthcheck', 'healthcheck.{path,readyPath,version,checks}'], kind: 'basic', name: '200 when every check passes, 503 otherwise' }, async (t) => {
  is((await new t.App().use(t.lib.healthcheck()).request('/health')).status, 200);
  const app = new t.App().use(t.lib.healthcheck({ path: '/h', readyPath: '/r', version: '9', checks: { db: () => true, mq: async () => false, io: () => { throw new Error('x'); } } }));
  for (const p of ['/h', '/r']) {
    const r = await app.request(p);
    const b: any = await r.json();
    eq([r.status, b.status, b.version, b.checks], [503, 'degraded', '9', { db: 'ok', mq: 'fail', io: 'fail' }]);
  }
});
both({ covers: ['healthcheck', 'healthcheck.{path,readyPath,version,checks}'], kind: 'wrong-input', name: 'wrong options are refused or answer' }, (t) => wrongOptions(['path', 'readyPath', 'version', 'checks'], (o) => new t.App().use(t.lib.healthcheck(o)).get('/', () => 1).request('/')));
both({ covers: ['logger', 'logger.{format,requestId,skip,onLog}'], kind: 'basic', name: 'a line per request, JSON, own sink, skip, request id header' }, async (t) => {
  const lines = capture(t);
  const r = await through(t, t.lib.logger());
  ok(lines.length === 1 && lines[0]!.includes('GET') && r.headers.get('x-request-id'));
  lines.length = 0;
  is((await through(t, t.lib.logger({ format: 'json', requestId: false }))).headers.get('x-request-id'), null);
  eq([JSON.parse(lines[0]!).method, JSON.parse(lines[0]!).path], ['GET', '/']);
  const got: any[] = [];
  const own = t.lib.logger({ onLog: (e: any) => got.push(e), skip: (_: any, p: string) => p === '/skip' });
  await through(t, own, h({ 'x-request-id': 'abc' }));
  await through(t, own, {}, () => 1, '/skip');
  eq([got.length, got[0].requestId, got[0].path], [1, 'abc', '/']);
});
both({ covers: ['logger', 'logger.{format,requestId,skip}'], kind: 'wrong-input', name: 'line breaks cannot forge a line; wrong options answer' }, async (t) => {
  const lines = capture(t);
  await through(t, t.lib.logger(), {}, () => 1, `/a%0d%0aforged?x=1`);
  is(lines.join('').split('\n').length, 1);
  await wrongOptions(['format', 'requestId'], (o) => through(t, t.lib.logger(o)));
});
both({ covers: ['logger.onLog'], kind: 'wrong-input', name: 'a log sink that throws does not break the answer' }, async (t) => {
  capture(t, 'error');
  is((await through(t, t.lib.logger({ onLog: () => { throw new Error('sink'); } }))).status, 200);
});
both({ covers: ['tracing', 'tracing.{serverTiming,exposeTraceparent,onSpan}', 'serverTiming'], kind: 'basic', name: 'continues a trace, Server-Timing, one span per request' }, async (t) => {
  const spans: any[] = [];
  const id = 'a'.repeat(32);
  const parent = 'b'.repeat(16);
  const r = await through(t, t.lib.tracing({ serverTiming: 'db', onSpan: (s: any) => spans.push(s) }), h({ traceparent: `00-${id}-${parent}-01` }), (c: any) => c.status(202).json({}));
  ok(r.headers.get('traceparent')!.startsWith(`00-${id}-`) && r.headers.get('server-timing')!.startsWith('db;dur='));
  await until(() => spans.length === 1);
  eq([spans[0].traceId, spans[0].parentSpanId, spans[0].status, spans[0].method, spans[0].path], [id, parent, 202, 'GET', '/']);
  const off = await through(t, t.lib.tracing({ serverTiming: false, exposeTraceparent: false }));
  eq([off.headers.get('traceparent'), off.headers.get('server-timing')], [null, null]);
  ok((await through(t, t.lib.serverTiming('m'))).headers.get('server-timing')!.startsWith('m;dur='));
  ok((await through(t, t.lib.serverTiming())).headers.get('server-timing')!.includes(';dur='));
});
both({ covers: ['tracing', 'tracing.{serverTiming,exposeTraceparent,onSpan}', 'serverTiming'], kind: 'wrong-input', name: 'a broken traceparent starts a new trace; a sink that throws and strange names are contained' }, async (t) => {
  await each([...sendable.map(headerText), `00-${'0'.repeat(32)}-${'b'.repeat(16)}-01`, `ff-${'a'.repeat(32)}-${'b'.repeat(16)}-01`], async (v) => ok(/^00-(?!0{32})[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test((await through(t, t.lib.tracing(), h({ traceparent: v }))).headers.get('traceparent')!)));
  is((await through(t, t.lib.tracing({ onSpan: () => { throw new Error('x'); } }))).status, 200);
  await each(sendable, async (s) => is((await through(t, t.lib.serverTiming(s))).status, 200));
  await wrongOptions(['serverTiming', 'exposeTraceparent'], (o) => through(t, t.lib.tracing(o)));
});

// ── Tokens and passwords ────────────────────────────────────────────────────
const SECRET = `${LAO} at least 32 characters long secret`;
const bearer = (token: string): RequestInit => h({ authorization: `Bearer ${token}` });
const who = (c: any) => ({ sub: c.user?.sub ?? null });
both({ covers: ['bareAuth', 'createToken', 'createToken.{expiresIn,algorithm,kid}', 'bareAuth.{secret,algorithms,issuer,audience,cookieName,isRevoked}'], kind: 'basic', name: 'HMAC tokens: valid, expired, other secret, claims, cookie' }, async (t) => {
  const { bareAuth, createToken } = t.lib;
  const status = async (o: any, token: string, init = bearer(token)) => (await through(t, bareAuth(o), init, who)).status;
  const token = await createToken({ sub: LAO }, SECRET, { expiresIn: '1h', kid: 'k1' });
  const [head, body] = token.split('.').slice(0, 2).map((x: string) => JSON.parse(Buffer.from(x, 'base64url').toString()));
  eq([head.alg, head.kid, body.sub], ['HS256', 'k1', LAO]);
  ok(Math.abs(body.exp - Date.now() / 1000 - 3600) < 5);
  const good = await through(t, bareAuth({ secret: SECRET }), bearer(token), who);
  eq([good.status, await good.json()], [200, { sub: LAO }]);
  is(await status(SECRET, token), 200);
  is(await status({ secret: `${SECRET}x` }, token), 401);
  is(await status({ secret: SECRET }, `${token}x`), 401);
  is(await status({ secret: SECRET }, '', {}), 401);
  is(await status({ secret: SECRET }, await createToken({ exp: 1 }, SECRET)), 401);
  is(await status({ secret: SECRET, algorithms: ['HS512'] }, token), 401);
  is(await status({ secret: SECRET, algorithms: ['HS512'] }, await createToken({}, SECRET, { algorithm: 'HS512', expiresIn: 60 })), 200);
  const claims = await createToken({ iss: 'me', aud: ['a', 'b'] }, SECRET, { expiresIn: 60 });
  is(await status({ secret: SECRET, issuer: 'me', audience: 'b' }, claims), 200);
  is(await status({ secret: SECRET, issuer: ['x', 'y'] }, claims), 401);
  is(await status({ secret: SECRET, audience: 'c' }, claims), 401);
  is(await status({ secret: SECRET, issuer: 'me' }, token), 401);
  is(await status({ secret: SECRET, cookieName: 'jwt' }, '', h({ cookie: `jwt=${token}` })), 200);
  is(await status({ secret: SECRET }, '', h({ cookie: `jwt=${token}` })), 401);
  is(await status({ secret: SECRET, isRevoked: async (p: any, tk: string) => p.sub === LAO && tk === token }, token), 401);
});
both({ covers: ['bareAuth.{publicKey,jwksUri,jwksCacheTtlMs,algorithms}', 'createToken.algorithm'], kind: 'basic', name: 'asymmetric keys: CryptoKey, JWK, PEM and a JWKS address that is cached' }, async (t) => {
  const { bareAuth, createToken } = t.lib;
  const status = async (o: any, token: string) => (await through(t, bareAuth(o), bearer(token), who)).status;
  const pair = async (alg: any) => await crypto.subtle.generateKey(alg, true, ['sign', 'verify']) as CryptoKeyPair;
  const es = await pair({ name: 'ECDSA', namedCurve: 'P-256' });
  const other = await pair({ name: 'ECDSA', namedCurve: 'P-256' });
  const token = await createToken({ sub: 'u' }, es.privateKey, { algorithm: 'ES256', expiresIn: 60, kid: 'one' });
  const jwk = await crypto.subtle.exportKey('jwk', es.publicKey);
  const pem = `-----BEGIN PUBLIC KEY-----\n${Buffer.from(await crypto.subtle.exportKey('spki', es.publicKey)).toString('base64')}\n-----END PUBLIC KEY-----`;
  for (const publicKey of [es.publicKey, jwk, pem]) is(await status({ publicKey, algorithms: ['ES256'] }, token), 200);
  is(await status({ publicKey: other.publicKey, algorithms: ['ES256'] }, token), 401);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const rsaKey = await crypto.subtle.importKey('pkcs8', rsa.privateKey.export({ type: 'pkcs8', format: 'der' }) as any, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  is(await status({ publicKey: rsa.publicKey.export({ type: 'spki', format: 'pem' }), algorithms: ['RS256'] }, await createToken({ sub: 'r' }, rsaKey, { expiresIn: 60 })), 200);
  let fetched = 0;
  const { BareJS } = await t.load('');
  const url = await t.serve(new BareJS().get('/jwks', () => { fetched++; return { keys: [{ ...jwk, kid: 'one', alg: 'ES256' }] }; }));
  const auth = bareAuth({ jwksUri: `${url}/jwks`, algorithms: ['ES256'], jwksCacheTtlMs: 60_000 });
  for (let i = 0; i < 3; i++) is((await through(t, auth, bearer(token), who)).status, 200);
  is(fetched, 1);
  const short = bareAuth({ jwksUri: `${url}/jwks?2`, algorithms: ['ES256'], jwksCacheTtlMs: 1 });
  for (let i = 0; i < 2; i++) { is((await through(t, short, bearer(token), who)).status, 200); await sleep(5); }
  is(fetched, 3);
});
both({ covers: ['bareAuth', 'createToken', 'bareAuth.{secret,algorithms,publicKey,jwksUri,jwksCacheTtlMs,issuer,audience,cookieName,isRevoked,revocationStore}', 'createToken.{expiresIn,algorithm,kid}'], kind: 'wrong-input', name: 'no wrong option or token text opens a route' }, async (t) => {
  const { bareAuth, createToken } = t.lib;
  capture(t, 'error');
  for (const o of ['secret', 'algorithms', 'publicKey', 'jwksUri', 'jwksCacheTtlMs', 'issuer', 'audience', 'cookieName', 'isRevoked', 'revocationStore']) await each(WRONG, async (v) => {
    let r: Response;
    try { r = await through(t, bareAuth({ secret: SECRET, [o]: v }), bearer('a.b.c'), who); } catch (e) { ok(e instanceof Error); return; }
    ok(r.status >= 400, `${o}: ${r.status}`);
  });
  await each(WRONG, async (v) => { let m: any; try { m = bareAuth(v as any); } catch { return; } ok((await through(t, m, bearer('a.b.c'), who)).status >= 400); });
  await each([...sendable.map(headerText), 'eyJhbGciOiJub25lIn0.e30.', '..', 'a.b.c.d'], async (s) => { is((await through(t, bareAuth(SECRET), bearer(s), who)).status, 401); is((await through(t, bareAuth(SECRET), h({ authorization: s }), who)).status, 401); });
  await each(['', undefined, null], async (s: any) => { await failsWith(() => createToken({}, s), /./); });
  await each(['x', '-1h', '', NaN, -5, '5 apples'], async (expiresIn: any) => {
    let token: string;
    try { token = await createToken({}, SECRET, { expiresIn }); } catch (e) { ok(e instanceof Error); return; }
    // NaN becomes `exp: null`, which bareAuth refuses
    if ((await through(t, bareAuth(SECRET), bearer(token), who)).status === 200) ok(JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).exp <= Date.now() / 1000 + 6);
  });
  await failsWith(() => createToken({}, SECRET, { algorithm: 'none' }), /./);
});
both({ covers: ['revokeToken', 'isTokenRevoked', 'bareAuth.revocationStore'], kind: 'basic', name: 'revoked in memory and in a shared store' }, async (t) => {
  const { bareAuth, createToken, revokeToken, isTokenRevoked } = t.lib;
  const token = await createToken({ sub: 'a', jti: `j-${Math.random()}` }, SECRET, { expiresIn: 600 });
  const get = async (o: any = {}) => (await through(t, bareAuth({ secret: SECRET, ...o }), bearer(token), who)).status;
  eq([isTokenRevoked(token), await get()], [false, 200]);
  revokeToken(token);
  eq([isTokenRevoked(token), await get()], [true, 401]);
  revokeToken('jti-1', 20);
  is(isTokenRevoked('jti-1'), true);
  await sleep(35);
  is(isTokenRevoked('jti-1'), false);
  const list = new Map<string, number>();
  const store = { revoke: async (k: string, ms: number) => { list.set(k, ms); }, isRevoked: async (k: string) => list.has(k) };
  const two = await createToken({ sub: 'b' }, SECRET, { expiresIn: 600 });
  const m = bareAuth({ secret: SECRET, revocationStore: store });
  is((await through(t, m, bearer(two), who)).status, 200);
  await revokeToken(two, 5000, store);
  is(await isTokenRevoked(two, store), true);
  is((await through(t, m, bearer(two), who)).status, 401);
});
both({ covers: ['revokeToken', 'isTokenRevoked'], kind: 'wrong-input', name: 'any text can be asked and revoked' }, (t) => each(sendable.filter(Boolean), (s) => { is(t.lib.isTokenRevoked(`${s}!`), false); t.lib.revokeToken(`${s}?`); is(t.lib.isTokenRevoked(`${s}?`), true); }));
const basic = (user: string, pass: string) => h({ authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}` });
both({ covers: ['basicAuth', 'basicAuth.{user,pass}', 'hasRole'], kind: 'basic', name: 'name and password, challenge, roles' }, async (t) => {
  const { basicAuth, hasRole, bareAuth, createToken } = t.lib;
  const m = basicAuth({ user: LAO, pass: `p:${EMOJI}` });
  is((await through(t, m, basic(LAO, `p:${EMOJI}`))).status, 200);
  is((await through(t, m, basic(LAO, 'p'))).status, 401);
  is((await through(t, m, basic('x', `p:${EMOJI}`))).status, 401);
  const none = await through(t, m);
  ok(none.status === 401 && /^Basic/i.test(none.headers.get('www-authenticate') ?? ''));
  const role = async (user: any) => (await through(t, [bareAuth(SECRET), hasRole('admin')], bearer(await createToken(user, SECRET, { expiresIn: 60 })), who)).status;
  eq([await role({ role: 'admin' }), await role({ role: 'user' }), await role({})], [200, 403, 403]);
  ok((await through(t, hasRole('admin'))).status >= 401);
});
both({ covers: ['basicAuth', 'basicAuth.{user,pass}', 'hasRole'], kind: 'wrong-input', name: 'missing credentials and roles are refused at the start; no header text gets in' }, async (t) => {
  const { basicAuth, hasRole } = t.lib;
  for (const o of ['user', 'pass']) await each([undefined, null, 0, {}, []], (v) => failsWith(() => basicAuth({ user: 'u', pass: 'p', [o]: v }), /./));
  await each([undefined, null, 0, {}, []], (v) => failsWith(() => hasRole(v), /./));
  await each(sendable, async (s) => {
    for (const a of [s, `Basic ${s}`, `Basic ${Buffer.from(s).toString('base64')}`]) is((await through(t, basicAuth({ user: 'u', pass: 'p' }), h({ authorization: headerText(a) }))).status, 401);
    for (const role of [s, [s], { admin: 1 }, null]) is((await through(t, [(c: any, n: any) => { c.user = { role }; return n(); }, hasRole('admin')])).status, 403);
  });
});
main({ covers: ['Hash', 'Hash.{make,verify,needsRehash}()'], kind: 'basic', name: 'salted hash that verifies only its own password' }, async (t) => {
  const { Hash } = t.lib;
  const [a, b] = await Promise.all([Hash.make(LAO), Hash.make(LAO)]);
  ok(a !== b && a.startsWith('$') && !a.includes(LAO));
  eq([await Hash.verify(LAO, a), await Hash.verify(`${LAO}x`, a), Hash.needsRehash(a), Hash.needsRehash('$2b$04$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu')], [true, false, false, true]);
});
main({ covers: ['Hash.{make,verify,needsRehash}()'], kind: 'wrong-input', name: 'a broken hash is false; an empty password never matches another' }, async (t) => {
  const { Hash } = t.lib;
  await each([...TEXTS, '$argon2id$', '$2b$99$x', '$scrypt$ln=1$a$b'], async (s) => { let r = false; try { r = await Hash.verify('pw', s); } catch (e) { ok(e instanceof Error); } is(r, false); Hash.needsRehash(s); });
  await each<any>([undefined, null], (v) => failsWith(() => Hash.make(v), /./));
  let empty: string | undefined;
  try { empty = await Hash.make(''); } catch { return; }
  is(await Hash.verify('x', empty), false);
});

// ── Validation ──────────────────────────────────────────────────────────────
const post = (body: unknown) => jsonInit(body);
main({ covers: ['Type', 'typebox', 'native', 'zod', 'Z', 'standard', 'validate'], kind: 'basic', name: 'each engine lets a right body through and refuses a wrong one with 400' }, async (t) => {
  const { Type, typebox, native, zod, Z, standard, validate } = t.lib;
  const tb = Type.Object({ name: Type.String({ minLength: 2 }), n: Type.Integer({ minimum: 1 }) });
  const js = { type: 'object', properties: { name: { type: 'string', minLength: 2 }, n: { type: 'integer', minimum: 1 } }, required: ['name', 'n'] };
  const zs = Z.object({ name: Z.string().min(2), n: Z.number().int().min(1) });
  const std = { '~standard': { version: 1, vendor: 'x', validate: async (v: any) => (typeof v?.name === 'string' && v.name.length > 1 && Number.isInteger(v.n) && v.n > 0 ? { value: v } : { issues: [{ message: 'no', path: ['name'] }] }) } };
  for (const [name, mw] of Object.entries({ typebox: typebox(tb), native: native(js), zod: zod(zs), standard: standard(std), vTypebox: validate(tb), vNative: validate(js), vZod: validate(zs), vStandard: validate(std), ownZod: validate(z.object({ name: z.string().min(2), n: z.number().int().min(1) })) })) {
    const send = async (v: unknown) => { const r = await through(t, [], post(v)).then(() => new t.App().post('/', mw, (c: any) => c.body).request('/', post(v))); return [r.status, await r.json() as any] as const; };
    eq(await send({ name: LAO, n: 1 }), [200, { name: LAO, n: 1 }]);
    for (const bad of [{ name: 'x', n: 1 }, { name: 'xx', n: 1.5 }, { name: 'xx' }, [], null, 'x', {}]) is((await send(bad))[0], 400, name);
  }
});
main({ covers: ['Type', 'typebox', 'native', 'zod', 'Z', 'standard', 'validate'], kind: 'wrong-input', name: 'broken JSON is 400; a missing schema never lets a body through' }, async (t) => {
  const { typebox, native, zod, standard, validate, Type, Z } = t.lib;
  const std = { '~standard': { version: 1, vendor: 'x', validate: () => { throw new Error('x'); } } };
  for (const mw of [typebox(Type.Object({ a: Type.String() })), native({ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }), zod(Z.object({ a: Z.string() })), standard(std)]) {
    const app = new t.App().post('/', mw, () => 'in');
    await each(TEXTS, async (s) => is((await app.request('/', post(s))).status, 400));
  }
  await each([undefined, null, 0, ''], async (s) => {
    for (const make of [typebox, zod, standard]) {
      let app: any;
      try { app = new t.App().post('/', make(s), () => 'in'); } catch { continue; }
      ok((await app.request('/', post({ a: 1 }))).status >= 400);
    }
  });
  ok(validate({ type: 'object' }));
});
main({ covers: ['schemaValidator', 'schemaValidator.{body,query,params,headers,cookies,response,stripUnknown,detail,maxBodySize}', 'schemaValidator.detail.{summary,description,tags,mcp}'], kind: 'basic', name: 'each part of a route schema, and its place in the OpenAPI document' }, async (t) => {
  const { Type, schemaValidator } = t.lib;
  const schemas = {
    params: Type.Object({ id: Type.Integer() }), query: Type.Object({ on: Type.Boolean() }), headers: Type.Object({ 'x-v': Type.String() }), cookies: Type.Object({ sid: Type.String() }),
    body: Type.Object({ a: Type.String() }), response: { 200: Type.Object({ got: Type.Any() }) }, stripUnknown: true, maxBodySize: 60, detail: { summary: 'S', description: LAO, tags: ['T'], mcp: false }
  };
  const handler = (c: any) => ({ got: { id: c.params.id, on: c.query.on, body: c.body, v: c.req.headers.get('x-v') }, secret: 1 });
  const good = { headers: { 'x-v': '1', cookie: 'sid=1' }, body: { a: 'x', extra: 1 } as any };
  for (const app of [new t.App().post('/i/:id', schemas, handler), new t.App().post('/i/:id', schemaValidator(schemas), handler)]) {
    const send = (path = '/i/7?on=true', o: any = good) => app.request(path, jsonInit(o.body ?? good.body, o.headers ?? good.headers));
    const r = await send();
    eq([r.status, await r.json()], [200, { got: { id: 7, on: true, body: { a: 'x' }, v: '1' } }]);
    for (const [path, o] of [['/i/x?on=true'], ['/i/7'], ['/i/7?on=maybe'], [undefined, { headers: { cookie: 'sid=1' } }], [undefined, { headers: { 'x-v': '1' } }], [undefined, { body: { a: 1 } }]] as const) is((await send(path as any, o)).status, 400, String(path));
    is((await send(undefined, { body: { a: 'x'.repeat(80) } })).status, 413);
    const op = t.lib.generateOpenAPISpec(app.routes).paths['/i/{id}'].post;
    eq([op.summary, op.description, op.tags], ['S', LAO, ['T']]);
    eq(op.parameters.map((p: any) => `${p.in}:${p.name}`).sort(), ['cookie:sid', 'header:x-v', 'path:id', 'query:on']);
  }
  const { mcp } = await t.load('mcp');
  const names = async (hide: boolean) => ((await (await new t.App().get('/tool', { detail: { mcp: !hide } }, () => 1).use(mcp()).request('/mcp', jsonInit({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { accept: 'application/json, text/event-stream' }))).json()) as any).result.tools.length;
  eq([await names(true), await names(false)], [0, 1]);
});
main({ covers: ['schemaValidator', 'schemaValidator.{body,query,params,headers,cookies,maxBodySize,stripUnknown}'], kind: 'wrong-input', name: 'any text in any part is 400 or a valid value, never a 5xx; prototype keys stay out' }, async (t) => {
  const { Type } = t.lib;
  const app = new t.App().post('/i/:id', { params: Type.Object({ id: Type.Integer() }), query: Type.Object({ q: Type.Optional(Type.Number()) }), body: Type.Object({ a: Type.Optional(Type.String()) }), stripUnknown: true, maxBodySize: 50_000 }, (c: any) => ({ id: c.params.id, body: c.body, polluted: ({} as any).x ?? null }));
  await each(sendable, async (s) => {
    for (const r of [await app.request(`/i/${encodeURIComponent(s)}`, post({})), await app.request(`/i/1?q=${encodeURIComponent(s)}`, post({})), await app.request('/i/1', post(s)), await app.request('/i/1', post({ a: s }))]) ok([200, 400, 404].includes(r.status), String(r.status));
  });
  eq(await (await app.request('/i/1', post('{"a":"x","__proto__":{"x":1},"constructor":{"prototype":{"x":1}}}'))).json(), { id: 1, body: { a: 'x' }, polluted: null });
  await each(['1.5', '1e3', '0x10', ' 1', '', '9'.repeat(400)], async (s) => ok([200, 400, 404].includes((await app.request(`/i/${encodeURIComponent(s)}`, post({}))).status)));
});
main({ covers: ['createResponseFilter', 'isStatusResponseMap'], kind: 'basic', name: 'removes undeclared fields, by status' }, (t) => {
  const { Type, createResponseFilter, isStatusResponseMap } = t.lib;
  const S = Type.Object({ a: Type.String(), list: Type.Array(Type.Object({ b: Type.Number() })) });
  eq(createResponseFilter(S)({ a: 'x', secret: 1, list: [{ b: 1, secret: 2 }] }), { a: 'x', list: [{ b: 1 }] });
  const by = createResponseFilter({ 200: Type.Object({ a: Type.String() }), 404: Type.Object({ e: Type.String() }) });
  eq([by({ a: 'x', e: 'y' }, 200), by({ a: 'x', e: 'y' }, 404)], [{ a: 'x' }, { e: 'y' }]);
  eq([isStatusResponseMap({ 200: S, 404: S }), isStatusResponseMap(S), isStatusResponseMap({})], [true, false, false]);
});
main({ covers: ['createResponseFilter', 'isStatusResponseMap'], kind: 'wrong-input', name: 'values of another type pass no secret; strange schemas are no status map' }, async (t) => {
  const { Type, createResponseFilter, isStatusResponseMap } = t.lib;
  const f = createResponseFilter(Type.Object({ a: Type.String() }));
  await each([null, undefined, 0, '', [], [{ secret: 1 }], { secret: 1 }, { a: { secret: 1 } }], (v) => { let out: any; try { out = f(v); } catch { return; } ok(!JSON.stringify(out ?? null).includes('secret'), JSON.stringify(out)); });
  await each(WRONG, (v) => is(isStatusResponseMap(v), false));
});
both({ covers: ['generateOpenAPISpec', 'generateOpenAPISpec.{title,version,description,servers,tags,securitySchemes,security,excludePaths}', 'generateOpenAPISpec.servers.{url,description}', 'generateOpenAPISpec.tags.{name,description}', 'renderDocsHTML'], kind: 'basic', name: 'document from a list of routes, and its page' }, (t) => {
  const routes = [{ method: 'GET', path: '/a/:id', handlers: [] }, { method: 'POST', path: '/b/*', handlers: [] }, { method: 'GET', path: '/c', handlers: [] }];
  const o = { title: 'T', version: '3', description: 'D', servers: [{ url: 'https://s.test', description: 'x' }], tags: [{ name: 'n', description: 'd' }], securitySchemes: { k: { type: 'http', scheme: 'bearer' } }, security: [{ k: [] }], excludePaths: ['/c'] };
  const spec = t.lib.generateOpenAPISpec(routes, o);
  eq([spec.info, spec.servers, spec.tags, spec.security, spec.components.securitySchemes], [{ title: 'T', version: '3', description: 'D' }, o.servers, o.tags, o.security, o.securitySchemes]);
  eq(Object.entries(spec.paths).map(([p, v]: any) => [p, Object.keys(v)]), [['/a/{id}', ['get']], ['/b/{wildcard}', ['post']]]);
  const page = t.lib.renderDocsHTML('/spec.json', LAO);
  ok(page.includes(`<title>${LAO}</title>`) && page.includes('data-url="/spec.json"'));
});
both({ covers: ['generateOpenAPISpec', 'generateOpenAPISpec.{title,version,description,servers,tags,securitySchemes,security,excludePaths}', 'renderDocsHTML'], kind: 'wrong-input', name: 'no markup through the title or address; empty lists' }, async (t) => {
  await each(TEXTS, (s) => { const page = t.lib.renderDocsHTML(`${s}"><script>evil()</script>`, `</title>${s}<script>evil()`); ok(!page.includes('<script>evil') && page.split('<script').length === 3); });
  eq(t.lib.generateOpenAPISpec([], {}).paths, {});
  for (const o of ['title', 'version', 'description', 'servers', 'tags', 'securitySchemes', 'security', 'excludePaths']) await each(WRONG, (v) => { try { ok(JSON.stringify(t.lib.generateOpenAPISpec([{ method: 'GET', path: '/a', handlers: [] }], { [o]: v }))); } catch (e) { ok(e instanceof Error); } });
});
both({ covers: ['idempotency.{maxBytes,maxSize,ignoreHeaders}'], kind: 'basic', name: 'a result that is not kept is never made twice; only an ignored header may change' }, async (t) => {
  const make = (o: any, size: number) => {
    let n = 0;
    const app = new t.App().post('/', t.lib.idempotency(o), (c: any) => { n++; return c.json({ v: 'x'.repeat(size) }); });
    const send = async (key: string, headers: Record<string, string> = {}) => (await app.request('/', jsonInit('{}', { 'idempotency-key': key, ...headers }))).status;
    return { send, runs: () => n };
  };
  const large = make({ maxSize: 100 }, 500);
  eq([await large.send('a'), await large.send('a'), large.runs()], [200, 409, 1]);
  const full = make({ maxBytes: 3000 }, 1000);
  for (const key of ['a', 'b', 'c', 'd']) is(await full.send(key), 200);
  eq([await full.send('a'), await full.send('d'), full.runs()], [409, 200, 4]);
  const strict = make({}, 1);
  eq([await strict.send('a', { 'x-shop': '1' }), await strict.send('a', { 'x-shop': '2' }), strict.runs()], [200, 409, 1]);
  const lenient = make({ ignoreHeaders: ['X-Shop'] }, 1);
  eq([await lenient.send('a', { 'x-shop': '1' }), await lenient.send('a', { 'x-shop': '2' }), lenient.runs()], [200, 200, 1]);
});
both({ covers: ['idempotency.maxKnownKeys'], kind: 'basic', name: 'new keys get 503 when the known keys are full, and an old one still replays' }, async (t) => {
  capture(t, 'warn');
  let runs = 0;
  const app = new t.App().use(t.lib.idempotency({ maxKnownKeys: 4 })).post('/', () => ({ run: ++runs }));
  const pay = async (key: string) => { const r = await app.request('/', { method: 'POST', headers: { 'idempotency-key': key } }); return [r.status, (await r.json() as any).run]; };
  // One caller gets half of the places
  eq([await pay('a'), await pay('b'), (await pay('c'))[0], await pay('a')], [[200, 1], [200, 2], 503, [200, 1]]);
  is(runs, 2);
});
checksOf('edge')({ covers: ['rateLimit.{perWorker,name}'], kind: 'basic', name: 'the options for workers change nothing without workers' }, async (t) => {
  for (const o of [{ perWorker: true }, { name: 'r' }]) {
    const app = new t.App().use(t.lib.rateLimit({ max: 1, keyGenerator: () => 'k', ...o })).get('/', () => 'x');
    eq([(await app.request('/')).status, (await app.request('/')).status], [200, 429]);
  }
});
