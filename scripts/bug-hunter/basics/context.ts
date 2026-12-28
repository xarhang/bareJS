/** `Context` and `EdgeContext`: reading the request, building the response, cookies, uploads, SSE. */
import { EMOJI, LAO, TEXTS, WRONG, checksOf, each, eq, failsWith, is, ok, req, sleep, until, type Tools } from './lib.ts';

const JSON_TYPE = { 'content-type': 'application/json' };
const main = checksOf('');
const edge = checksOf('edge');
const both = checksOf('', 'edge');
/** Runs `fn` as the handler of any path. */
const run = (t: Tools, fn: (ctx: any) => any, init: RequestInit = {}, path = '/'): Promise<Response> => new t.App().all('/*', fn).get('/', fn).post('/', fn).request(path, init);
const text = async (r: Response | Promise<Response>) => (await r).text();
const json = async (r: Response | Promise<Response>): Promise<any> => (await r).json();
/** The value that `fn` reads in a handler, without going through a response. */
const read = async (t: Tools, fn: (ctx: any) => any, init?: RequestInit, path?: string): Promise<any> => {
  let v: any; let e: any;
  await run(t, async (c) => { try { v = await fn(c); } catch (x) { e = x; } return 'x'; }, init, path);
  if (e) throw e;
  return v;
};

both({ covers: ['Ctx', 'Ctx.{req,query,cookies,store,user,body,requestId,ip}', 'Ctx.{get,set}()'], kind: 'basic', name: 'what a handler can read, and values that live for one request' }, async (t) => {
  const seen = await read(t, (c) => ({
    method: c.req.method, q: { ...c.query }, cookies: { ...c.cookies }, id: c.requestId, ip: c.ip, body: c.body, none: c.get('zz') ?? null, user: c.user ?? null, map: c.store instanceof Map
  }), { headers: { cookie: 'a=1; b=%E0%BA%AA; bad=%zz', 'x-request-id': 'req-1' } }, `/?a=1&a=2&l=${encodeURIComponent(LAO)}`);
  eq(seen, { method: 'GET', q: { a: '2', l: LAO }, cookies: { a: '1', b: 'ສ', bad: '%zz' }, id: 'req-1', ip: '0.0.0.0', body: undefined, none: null, user: null, map: true });
  const app = new t.App().use((c: any, next: any) => { c.set('n', { deep: LAO }); c.user = { id: 7 }; return next(); }).get('/', (c: any) => ({ n: c.get('n'), user: c.user }));
  eq(await json(app.request('/')), { n: { deep: LAO }, user: { id: 7 } });
  const [a, b] = [await read(t, (c) => c.requestId), await read(t, (c) => c.requestId)];
  ok(/^[0-9a-f-]{36}$/.test(a) && a !== b);
});
both({ covers: ['Ctx.{query,cookies,requestId}'], kind: 'wrong-input', name: 'strange query, cookie and id text stays plain data' }, (t) => each(TEXTS, async (s) => {
  if (s === '\ud800') return;
  const v = await read(t, (c) => ({ q: c.query.v, id: c.requestId, keys: Object.keys(c.query) }), { headers: { 'x-request-id': Buffer.from(s, 'utf8').toString('latin1').replace(/[\0\r\n]/g, '') } }, `/?v=${encodeURIComponent(s)}&__proto__=1`);
  is(v.q, s);
  eq(v.keys, ['v']);
  ok(v.id.length > 0 && v.id.length <= 128);
  is(await read(t, (c) => c.cookies.c, { headers: { cookie: `c=${encodeURIComponent(s)}; =x; ;; __proto__=1; novalue` } }), s);
}));
both({ covers: ['Ctx.{get,set,status}()', 'Ctx.user'], kind: 'wrong-input', name: 'any key and value is safe; wrong statuses give an error, not a broken answer' }, async (t) => {
  await each(TEXTS, async (k) => is(await read(t, (c) => { c.set(k, k); return c.get(k); }), k));
  await each(WRONG, async (v) => { const got = await read(t, (c) => { c.set('v', v); c.user = v; return [c.get('v')]; }); ok(Object.is(got[0], v)); });
  await each([0, 99, 600, 1000, NaN, -1, 1.5, 'x', null, undefined], async (s) => {
    let r: Response;
    try { r = await run(t, (c) => c.status(s).json({})); } catch (e) { ok(e instanceof Error); return; }
    ok(r.status >= 200 && r.status < 600);
  });
});
both({ covers: ['Ctx.{json,text,html,send,setHeader,status}()'], kind: 'basic', name: 'responses with the documented type, status and headers' }, async (t) => {
  const j = await run(t, (c) => c.setHeader('X-A', '1').status(201).json({ l: LAO, e: EMOJI }));
  eq([j.status, j.headers.get('x-a'), j.headers.get('content-type')!.split(';')[0]], [201, '1', 'application/json']);
  eq(await j.json(), { l: LAO, e: EMOJI });
  const x = await run(t, (c) => c.text(LAO, 202));
  eq([x.status, x.headers.get('content-type'), await x.text()], [202, 'text/plain; charset=utf-8', LAO]);
  const h = await run(t, (c) => c.html(`<b>${LAO}</b>`, 404));
  eq([h.status, h.headers.get('content-type'), await h.text()], [404, 'text/html; charset=utf-8', `<b>${LAO}</b>`]);
  const s = await run(t, (c) => c.status(400).send('no', { why: 1 }));
  const { status, ...rest } = await s.json() as any;
  eq([s.status, Boolean(status), rest], [400, true, { msg: 'no', why: 1 }]);
});
const send = async (t: Tools) => {
  eq(await json(run(t, (c) => c.send('hi'))), { status: 'success', msg: 'hi' });
  eq(await json(run(t, (c) => c.status(404).send('no'))), { status: 'error', msg: 'no' });
};
main({ covers: ['Ctx.send()'], kind: 'basic', name: 'send() says success or error, as in llms.txt' }, send);
edge({ covers: ['Ctx.send()'], kind: 'basic', name: 'send() says success or error, as in llms.txt' }, send);
both({ covers: ['Ctx.setHeader()'], kind: 'attack', name: 'a header value cannot add a second header' }, async (t) => {
  const r = await run(t, (c) => c.setHeader('x-a', 'v\r\nx-injected: 1').setHeader('x-b\r\nx-injected2', '1').json({}));
  eq([r.headers.get('x-injected'), r.headers.get('x-injected2')], [null, null]);
});
both({ covers: ['Ctx.{json,text,html,send}()'], kind: 'wrong-input', name: 'any text and value can be sent' }, async (t) => {
  await each(TEXTS.filter((s) => s !== '\ud800'), async (s) => {
    is(await text(run(t, (c) => c.text(s))), s);
    is(await text(run(t, (c) => c.html(s))), s);
    is((await json(run(t, (c) => c.json({ s })))).s, s);
    is((await json(run(t, (c) => c.send(s)))).msg, s);
  });
  await each([null, 0, '', false, [], {}, 1e300], async (v) => eq(await json(run(t, (c) => c.json(v))), v));
});
both({ covers: ['Ctx.redirect()'], kind: 'basic', name: '302 by default, any 3xx, with cookies and headers' }, async (t) => {
  const r = await run(t, (c) => { c.setHeader('x-a', '1'); c.setCookie('k', 'v'); return c.redirect('/next'); });
  eq([r.status, r.headers.get('location'), r.headers.get('x-a'), r.headers.get('set-cookie')!.slice(0, 3)], [302, '/next', '1', 'k=v']);
  for (const s of [301, 303, 307, 308]) is((await run(t, (c) => c.redirect('https://a.test/', s))).status, s);
});
both({ covers: ['Ctx.redirect()'], kind: 'wrong-input', name: 'no header can be added through the address' }, (t) => each(TEXTS.filter((s) => s !== '\ud800' && s !== '\0'), async (s) => {
  const r = await run(t, (c) => c.redirect(encodeURI(s) === s ? s : Buffer.from(s).toString('latin1')));
  is(r.headers.get('x-injected'), null);
}));
both({ covers: ['Ctx.problem()'], kind: 'basic', name: 'RFC 9457 body with text or an object' }, async (t) => {
  const r = await run(t, (c) => c.problem(404, 'gone'), {}, '/a/b?x=1');
  eq([r.status, r.headers.get('content-type')!.split(';')[0]], [404, 'application/problem+json']);
  eq(await r.json(), { type: 'about:blank', title: 'Not Found', status: 404, detail: 'gone', instance: '/a/b' });
  eq(await json(run(t, (c) => c.problem(422, { type: 'https://e.test/x', title: LAO, detail: 'd', instance: '/i', status: 200, code: 7 }))), { type: 'https://e.test/x', title: LAO, status: 422, detail: 'd', instance: '/i', code: 7 });
});
main({ covers: ['Context.problem.{type,title,status,detail,instance}'], kind: 'basic', name: 'every field can be set; the argument decides the status' }, async (t) => {
  eq(await json(run(t, (c) => c.problem(409, { type: 't', title: 'T', status: 500, detail: 'D', instance: 'I' }))), { type: 't', title: 'T', status: 409, detail: 'D', instance: 'I' });
});
both({ covers: ['Ctx.problem()'], kind: 'wrong-input', name: 'missing and strange details' }, (t) => each([undefined, null, '', {}, LAO, 'x'.repeat(20_000), '\0'], async (v) => {
  const r = await run(t, (c) => c.problem(400, v));
  is(r.status, 400);
  is(((await r.json()) as any).status, 400);
}));
both({ covers: ['Ctx.jsonBody()'], kind: 'basic', name: 'parses once, 413 over the limit, 400 for broken JSON' }, async (t) => {
  const post = (body: string) => ({ method: 'POST', body, headers: { 'content-type': 'application/json' } });
  eq(await read(t, async (c) => [await c.jsonBody(), await c.jsonBody()], post(`{"a":"${LAO}"}`)), [{ a: LAO }, { a: LAO }]);
  await failsWith(() => read(t, (c) => c.jsonBody(10), post('"123456789"')), 413);
  is(await read(t, (c) => c.jsonBody(11), post('"123456789"')), '123456789');
  await failsWith(() => read(t, (c) => c.jsonBody(), post(`"${'x'.repeat(1 << 20)}"`)), 413);
  is((await run(t, async (c) => c.jsonBody(5), post('"123456789"'))).status, 413);
});
both({ covers: ['Ctx.jsonBody()'], kind: 'wrong-input', name: 'empty, broken and hostile JSON never gives a 5xx or a polluted object' }, async (t) => {
  await each([...TEXTS, '{"a":1}}', '[1,]', 'NaN', '"\\ud800"', '[['.repeat(50)], async (body) => {
    const r = await run(t, async (c) => ({ v: (await c.jsonBody()) ?? null }), { method: 'POST', body, headers: { 'content-type': 'application/json' } });
    ok([200, 400].includes(r.status), `status ${r.status}`);
  });
  const v = await read(t, (c) => c.jsonBody(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"__proto__":{"admin":true},"a":{"constructor":{"prototype":{"x":1}}}}' });
  ok(v.admin === undefined && ({} as any).x === undefined && ({} as any).admin === undefined);
});
edge({ covers: ['Ctx.textBody()', 'Ctx.appendHeader()', 'Ctx.{env,executionCtx}'], kind: 'basic', name: 'text body, repeated headers, bindings' }, async (t) => {
  is(await read(t, (c) => c.textBody(), { method: 'POST', body: LAO }), LAO);
  const r = await run(t, (c) => c.appendHeader('X-L', 'a').appendHeader('x-l', 'b').appendHeader('set-cookie', 'a=1').appendHeader('Set-Cookie', 'b=2').json({}));
  eq([r.headers.get('x-l'), r.headers.getSetCookie()], ['a, b', ['a=1', 'b=2']]);
  const ec = { waitUntil() {} };
  const app = new t.App().get('/', (c: any) => ({ key: c.env.KEY, same: c.executionCtx === ec }));
  eq(await json(app.fetch(req('/'), { KEY: 'k' }, ec)), { key: 'k', same: true });
  eq(await json(app.request('/', {}, { KEY: 'z' })), { key: 'z', same: false });
});
edge({ covers: ['Ctx.{textBody,appendHeader}()', 'Ctx.{env,executionCtx}', 'Ctx'], kind: 'wrong-input', name: 'missing body and bindings, line breaks in values' }, async (t) => {
  is(await read(t, (c) => c.textBody()), '');
  is((await run(t, (c) => c.appendHeader('x-a', 'v\r\nx-injected: 1').json({}))).headers.get('x-injected'), null);
  await each([undefined, null, {}, 'text'], async (e) => ok((await new t.App().get('/', (c: any) => ({ env: typeof c.env })).fetch(req('/'), e)).status < 500));
});

main({ covers: ['Ctx.{queryAll,getQuery,getHeader,header}()'], kind: 'basic', name: 'single and repeated query values, request headers' }, async (t) => {
  eq(await read(t, (c) => [c.queryAll('a'), c.queryAll('z'), c.getQuery('a'), c.getQuery('z')], {}, '/?a=1&b=2&a=3'), [['1', '3'], [], '3', undefined]);
  eq(await read(t, (c) => [c.getHeader('X-One'), c.header('x-one'), c.getHeader('x-none'), c.header('x-empty')], { headers: { 'x-one': '1', 'x-empty': '' } }), ['1', '1', undefined, undefined]);
});
checksOf('edge')({ covers: ['Ctx.queryAll()'], kind: 'basic', name: 'every value of a repeated query parameter' }, async (t) => {
  eq(await read(t, (c) => [c.queryAll('a'), c.queryAll('z')], {}, '/?a=1&b=2&a=3'), [['1', '3'], []]);
});
main({ covers: ['Ctx.{queryAll,getQuery,getHeader,header}()'], kind: 'wrong-input', name: 'any key gives undefined or an empty list' }, (t) => each(TEXTS, async (s) => {
  eq(await read(t, (c) => [c.queryAll(s), c.getQuery(s)]), [[], undefined]);
  try { is(await read(t, (c) => c.getHeader(s)), undefined); } catch (e) { ok(e instanceof TypeError); /* a name that no header can have */ }
}));
main({ covers: ['Ctx.{bytes,rawBytes,rawText}()'], kind: 'basic', name: 'binary response, raw body more than once, limits' }, async (t) => {
  const r = await run(t, (c) => c.bytes(new Uint8Array([0, 255, 10]), 'image/x', 206));
  eq([r.status, r.headers.get('content-type'), [...new Uint8Array(await r.arrayBuffer())]], [206, 'image/x', [0, 255, 10]]);
  is((await run(t, (c) => c.bytes(new ArrayBuffer(1)))).headers.get('content-type'), 'application/octet-stream');
  const post = { method: 'POST', body: LAO };
  eq(await read(t, async (c) => [await c.rawText(), await c.rawText(), Buffer.from(await c.rawBytes()).toString()], post), [LAO, LAO, LAO]);
  await failsWith(() => read(t, (c) => c.rawText(3), post), 413);
  await failsWith(() => read(t, (c) => c.rawBytes(3), post), 413);
});
main({ covers: ['Ctx.{bytes,rawBytes,rawText}()'], kind: 'wrong-input', name: 'empty and missing bodies' }, async (t) => {
  eq(await read(t, async (c) => [await c.rawText(), (await c.rawBytes()).length]), ['', 0]);
  is((await (await run(t, (c) => c.bytes(new Uint8Array(0)))).arrayBuffer()).byteLength, 0);
  await each(TEXTS.filter((s) => s !== '\ud800'), async (s) => is(await read(t, (c) => c.rawText(), { method: 'POST', body: s }), s));
});
main({ covers: ['Ctx.jsonBodySyncOrAsync()', 'Ctx.{reset,detach}()', 'Context'], kind: 'basic', name: 'a Context can be made, reset and detached by hand' }, async (t) => {
  const c = new t.lib.Context();
  c.reset(req('/?a=1', { method: 'POST', body: '{"x":1}', headers: JSON_TYPE }));
  eq([c.query.a, await c.jsonBodySyncOrAsync()], ['1', { x: 1 }]);
  c.set('k', 1).status(201).setHeader('x-a', '1');
  c.reset(req('/'));
  eq([c.get('k'), c.query.a, c.json({}).status], [undefined, undefined, 200]);
  is(c.detach(), c);
  // Detached: the pool gives the next request another object
  const kept: any[] = [];
  const app = new t.App({ poolSize: 8 }).get('/:n', (x: any) => { if (x.params.n === '1') kept.push(x.detach()); return x.params.n; });
  await app.request('/1');
  await app.request('/2');
  is(kept[0].params.n, '1');
  is(new t.lib.Context(true) instanceof t.lib.Context, true);
});
main({ covers: ['Ctx.jsonBodySyncOrAsync()', 'Context'], kind: 'wrong-input', name: 'no body, broken body, wrong constructor values' }, async (t) => {
  const make = (init?: RequestInit) => new t.lib.Context().reset(req('/', init));
  ok([null, undefined].includes(await make().jsonBodySyncOrAsync()));
  await failsWith(async () => { await make({ method: 'POST', body: '{', headers: JSON_TYPE }).jsonBodySyncOrAsync(100, true); }, 400);
  await failsWith(async () => { await make({ method: 'POST', body: '"12345"', headers: JSON_TYPE }).jsonBodySyncOrAsync(3); }, 413);
  await each([undefined, null, [], '', LAO], (v) => { is(new t.lib.Context(v).reset(req('/', { headers: { 'x-forwarded-for': '6.6.6.6' } })).ip === '6.6.6.6', false); });
});

both({ covers: ['Ctx.{setCookie,deleteCookie}()', 'Ctx.setCookie.{httpOnly,secure,sameSite,path,domain,maxAge,expires}'], kind: 'basic', name: 'safe defaults, every attribute, delete' }, async (t) => {
  const c = async (f: (c: any) => any) => (await run(t, async (x) => { await f(x); return x.json({}); })).headers.getSetCookie();
  eq(await c((x) => x.setCookie('a', LAO)), [`a=${encodeURIComponent(LAO)}; Path=/; HttpOnly; SameSite=Lax`]);
  const [full] = await c((x) => x.setCookie('a', '1', { httpOnly: false, secure: true, sameSite: 'None', path: '/p', domain: 'a.test', maxAge: 60, expires: new Date(0) }));
  const parts = full!.split('; ');
  eq(parts.sort(), ['Domain=a.test', 'Expires=Thu, 01 Jan 1970 00:00:00 GMT', 'Max-Age=60', 'Path=/p', 'SameSite=None', 'Secure', 'a=1']);
  is((await c((x) => { x.setCookie('a', '1'); x.setCookie('b', '2'); })).length, 2);
  const [gone] = await c((x) => x.deleteCookie('a', { path: '/p', domain: 'a.test' }));
  ok(gone!.startsWith('a=;') && gone!.includes('Max-Age=0') && gone!.includes('Path=/p') && gone!.includes('Domain=a.test'));
});
both({ covers: ['Ctx.{setCookie,getSignedCookie}()', 'Ctx.setCookie.secret'], kind: 'basic', name: 'a signed cookie is read back with the same secret and name only' }, async (t) => {
  const secret = `${LAO} secret`;
  const set = await run(t, async (c) => { await c.setCookie('id', LAO, { secret }); return c.json({}); });
  const pair = set.headers.getSetCookie()[0]!.split(';')[0]!;
  const get = (cookie: string, name = 'id', s = secret) => read(t, (c) => c.getSignedCookie(name, s), { headers: { cookie } });
  is(await get(pair), LAO);
  is(await get(pair, 'id', 'other'), null);
  is(await get(pair.replace('id=', 'admin='), 'admin'), null);
  is(await get(pair.slice(0, -2)), null);
  is(await get(''), null);
});
both({ covers: ['Ctx.{setCookie,deleteCookie,getSignedCookie}()', 'Ctx.setCookie.{maxAge,expires,path,domain,sameSite,secret}'], kind: 'wrong-input', name: 'no attribute or cookie can be added through a value; an empty secret is refused' }, async (t) => {
  await each(TEXTS.filter((s) => s !== '\ud800'), async (s) => {
    const r = await run(t, async (c) => { c.setCookie('a', `${s}; Domain=evil`); for (const o of [{ path: '/; HttpOnly=no; x' }, { domain: 'd\r\nx-injected: 1' }]) try { c.setCookie('b', '1', o); } catch { /* refused */ } return c.json({}); });
    is(r.headers.get('x-injected'), null);
    const [a, ...others] = r.headers.getSetCookie();
    ok(!/;\s*Domain=/.test(a!), a);
    ok(others.every((b) => b.split(';').length <= 5 && !b.includes('HttpOnly=no;')), others.join());
    is(await read(t, (c) => c.getSignedCookie('a', 'k'), { headers: { cookie: `a=${encodeURIComponent(s)}` } }), null);
  });
  await failsWith(() => read(t, (c) => c.setCookie('a', '1', { secret: '' })), /secret/i);
  await failsWith(() => read(t, (c) => c.getSignedCookie('a', '')), /secret/i);
  const [c] = (await run(t, (x) => { x.setCookie('a', '1', { maxAge: NaN, expires: new Date(NaN), }); try { x.setCookie('b', '1', { sameSite: 'Evil; X' }); } catch { /* refused */ } return x.json({}); })).headers.getSetCookie();
  is(c, 'a=1; Path=/; HttpOnly; SameSite=Lax');
});
both({ covers: ['Ctx.defer()', 'Ctx.onAbort()', 'Ctx.signal'], kind: 'basic', name: 'clean-up after the answer in reverse order; abort when the client leaves' }, async (t) => {
  const log: string[] = [];
  await run(t, (c) => { c.defer(() => { log.push('1'); }); c.defer(async () => { log.push('2'); }); log.push('h'); return 'x'; });
  await until(() => log.length === 3);
  eq(log, ['h', '2', '1']);
  let cleaned = 0;
  await run(t, (c) => { c.defer(() => { cleaned++; }); throw Object.assign(new Error('x'), { status: 400 }); });
  await until(() => cleaned === 1);
  const ac = new AbortController();
  let aborted = 0; let removed = 0; let signal: any;
  const done = new t.App().get('/', async (c: any) => { signal = c.signal; c.onAbort(() => { aborted++; }); c.onAbort(() => { removed++; })(); ac.abort(); await sleep(1); return 'x'; }).fetch(req('/', { signal: ac.signal }));
  await Promise.resolve(done).catch(() => {});
  eq([aborted, removed, signal.aborted], [1, 0, true]);
});
both({ covers: ['Ctx.{defer,onAbort}()'], kind: 'wrong-input', name: 'a clean-up that throws does not stop the others or the answer' }, async (t) => {
  let n = 0;
  const r = await run(t, (c) => { c.defer(() => { n++; }); c.defer(() => { throw new Error('x'); }); c.defer(async () => { throw new Error('y'); }); c.defer(undefined); return 'fine'; });
  is(await r.text(), 'fine');
  await until(() => n === 1);
});
main({ covers: ['Ctx.{signal,onAbort}', 'Ctx.onAbort()'].slice(1), kind: 'basic', name: 'a client that leaves a real server aborts the request' }, async (t) => {
  let aborted = 0;
  const url = await t.serve(new t.App().get('/', async (c: any) => { c.onAbort(() => { aborted++; }); await sleep(1500); return 'x'; }));
  await fetch(url, { signal: AbortSignal.timeout(80) }).catch(() => {});
  await until(() => aborted === 1);
});

main({ covers: ['Ctx.sse()', 'Ctx.sse.{status,headers}'], kind: 'basic', name: 'event stream from a function or an async generator' }, async (t) => {
  const r = await run(t, (c) => c.sse((send: any, close: any) => { send({ a: LAO }, 'ev', '7'); send('plain'); close(); }, { status: 202, headers: { 'x-a': '1' } }));
  eq([r.status, r.headers.get('x-a'), r.headers.get('content-type')!.split(';')[0]], [202, '1', 'text/event-stream']);
  const body = await r.text();
  ok(body.includes('event: ev') && body.includes('id: 7') && body.includes(`data: {"a":"${LAO}"}`) && body.includes('data: '));
  const gen = await text(run(t, (c) => c.sse((async function* () { yield { n: 1 }; yield { n: 2 }; })())));
  eq(gen.match(/"n":\d/g), ['"n":1', '"n":2']);
});
main({ covers: ['Ctx.sse()', 'Ctx.sse.{status,headers}'], kind: 'wrong-input', name: 'line breaks cannot start another event; an error ends the stream' }, async (t) => {
  const body = await text(run(t, (c) => c.sse((send: any, close: any) => { send('a\n\nevent: evil\ndata: x', 'e\nevent: evil2', '1\ndata: y'); close(); })));
  ok(!/^event: evil/m.test(body) && !/^data: y/m.test(body), body);
  await Promise.race([run(t, (c) => c.sse(async () => { throw new Error('x'); })).then((r) => r.text()).catch(() => ''), sleep(2000).then(() => { throw new Error('the stream does not end'); })]);
  await each([undefined, null, {}, { status: undefined, headers: undefined }], async (init) => is((await run(t, (c) => c.sse((_: any, close: any) => close(), init))).status, 200));
});

const form = (...parts: Array<[string, string | File]>): RequestInit => { const f = new FormData(); for (const [k, v] of parts) f.append(k, v as any); return { method: 'POST', body: f }; };
const png = (name: string, size = 4) => new File(['x'.repeat(size)], name, { type: 'image/png' });
main({ covers: ['Ctx.upload()', 'Ctx.upload.{maxFileSize,maxFiles,allowedTypes}'], kind: 'basic', name: 'fields and files with a safe name; size, count and type limits' }, async (t) => {
  const v = await read(t, async (c) => { const r = await c.upload({ allowedTypes: ['image/png'] }); return { fields: { ...r.fields }, f: r.files.map((x: any) => [x.fieldName, x.filename, x.type, x.size]), text: await r.files[0].file.text() }; }, form(['t', LAO], ['doc', png('a.png')]));
  eq(v, { fields: { t: LAO }, f: [['doc', 'a.png', 'image/png', 4]], text: 'xxxx' });
  const fails = (o: any, init: RequestInit, status: number) => failsWith(() => read(t, (c) => c.upload(o), init), status);
  await fails({ maxFileSize: 3 }, form(['a', png('a')]), 413);
  await fails({ maxFiles: 1 }, form(['a', png('a')], ['b', png('b')]), 413);
  await fails({ allowedTypes: ['text/plain'] }, form(['a', png('a')]), 415);
  is((await read(t, (c) => c.upload({ maxFileSize: 4, maxFiles: 1 }), form(['a', png('a')]))).files.length, 1);
});
const parts = async (c: any, o?: any) => { const out: any[] = []; for await (const p of c.uploadStream(o)) out.push(p.type === 'file' ? [p.fieldName, p.filename, p.contentType, await new Response(p.stream).text()] : [p.fieldName, p.value]); return out; };
main({ covers: ['Ctx.uploadStream()', 'Ctx.uploadStream.{maxFileSize,maxFiles,maxFieldSize,maxFields,allowedTypes}'], kind: 'basic', name: 'the same limits while streaming' }, async (t) => {
  eq(await read(t, (c) => parts(c, { allowedTypes: ['image/png'] }), form(['t', LAO], ['doc', png('a.png')])), [['t', LAO], ['doc', 'a.png', 'image/png', 'xxxx']]);
  const fails = (o: any, init: RequestInit, status: number) => failsWith(() => read(t, (c) => parts(c, o), init), status);
  await fails({ maxFileSize: 3 }, form(['a', png('a')]), 413);
  await fails({ maxFiles: 1 }, form(['a', png('a')], ['b', png('b')]), 413);
  await fails({ maxFieldSize: 3 }, form(['a', '1234']), 413);
  await fails({ maxFields: 1 }, form(['a', '1'], ['b', '2']), 413);
  await fails({ allowedTypes: ['text/plain'] }, form(['a', png('a')]), 415);
});
main({ covers: ['Ctx.{upload,uploadStream}()', 'Ctx.upload.{maxFileSize,maxFiles,allowedTypes}', 'Ctx.uploadStream.{maxFileSize,maxFiles,maxFieldSize,maxFields,allowedTypes}'], kind: 'wrong-input', name: 'file names never leave the folder; broken forms are client errors; zero limits hold' }, async (t) => {
  await each(['../../etc/passwd', '..\\..\\x', '/etc/passwd', '.', '..', '.env', 'CON', `${LAO}.png`, `${EMOJI}.png`, 'a\0b.png'], async (name) => {
    for (const f of [async (c: any) => (await c.upload({ maxFiles: 5 })).files[0].safeName, async (c: any) => { for await (const p of c.uploadStream()) { await p.stream?.cancel(); return p.safeName; } }]) {
      const safe = await read(t, f, form(['f', png(name)]));
      ok(typeof safe === 'string' && safe.length > 0 && !/[\\/\0]/.test(safe) && !/^\.\.?$/.test(safe), `safeName ${safe}`);
    }
  });
  for (const [type, body] of [['multipart/form-data', 'x'], ['multipart/form-data; boundary=', 'x'], ['multipart/form-data; boundary=b', ''], ['multipart/form-data; boundary=b', '--b\r\nbroken'], ['text/plain', LAO], ['multipart/form-data; boundary=b', '--b\r\nContent-Disposition: form-data; name="a"\r\n\r\nno end']] as const) {
    for (const f of [(c: any) => c.upload(), (c: any) => parts(c)]) {
      const r = await run(t, async (c) => { await f(c); return 'ok'; }, { method: 'POST', body, headers: { 'content-type': type } });
      ok(r.status < 500, `${type} ${body}: ${r.status}`);
    }
  }
  for (const f of [(c: any) => c.upload({ maxFiles: 0 }), (c: any) => c.upload({ maxFileSize: 0 }), (c: any) => parts(c, { maxFiles: 0 }), (c: any) => parts(c, { maxFileSize: 0 })]) await failsWith(() => read(t, f, form(['a', png('a')])), 413);
  for (const f of [(c: any) => parts(c, { maxFields: 0 }), (c: any) => parts(c, { maxFieldSize: 0 })]) await failsWith(() => read(t, f, form(['a', '1'])), 413);
  for (const f of [(c: any) => c.upload({ allowedTypes: [] }), (c: any) => parts(c, { allowedTypes: [] })]) await read(t, f, form(['a', png('a')])).catch((e) => is(e.status, 415));
});
main({ covers: ['Ctx.{upload,uploadStream}()'], kind: 'wrong-input', name: 'safeName fits in a file system' }, async (t) => {
  for (const name of ['x'.repeat(2000), `${LAO.repeat(30)}.png`]) for (const f of [async (c: any) => (await c.upload()).files[0].safeName, async (c: any) => { for await (const p of c.uploadStream()) { await p.stream?.cancel(); return p.safeName; } }]) {
    ok(Buffer.byteLength(await read(t, f, form(['f', png(name)]))) <= 255);
  }
});
