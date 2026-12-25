/** `bareClient`, `bareRpc` and `bareTransformer`, in memory and over the network. */
import { EMOJI, LAO, TEXTS, WRONG, capture, checksOf, each, eq, failsWith, is, ok, sleep, until, type Tools } from './lib.ts';

const check = checksOf('', 'edge', 'client');
const main = checksOf('');
const sendable = TEXTS.filter((s) => s !== '\ud800');
/** Answers with what it was asked. */
const echo = async (t: Tools) => {
  const { BareJS } = t.edge ? { BareJS: t.App } : await t.load('');
  const app = new BareJS();
  const h = async (c: any) => ({ m: c.req.method, id: c.params.id ?? null, q: Object.fromEntries(new URL(c.req.url).searchParams), h: c.req.headers.get('x-h'), b: c.req.method === 'GET' || c.req.method === 'DELETE' ? null : await c.req.json() });
  for (const m of ['get', 'post', 'put', 'patch', 'delete']) app[m]('/users/:id', h);
  return app.get('/bad', (c: any) => c.status(422).json({ why: LAO })).get('/none', () => new Response(null, { status: 204 })).get('/text', () => LAO)
    .get('/slow', () => sleep(300).then(() => 1));
};
const OPTIONS = { params: { id: `${LAO}/x` }, query: { q: EMOJI, n: 1, b: true, u: undefined }, headers: { 'x-h': 'one' } };

check({ covers: ['bareClient', 'bareClient().{get,post,put,patch,delete}()', 'bareClient().safe', 'bareClient.{headers,fetch}'], kind: 'basic', name: 'every method sends path, query, headers and body, in memory and over the network' }, async (t) => {
  const app = await echo(t);
  const targets: any[] = [app];
  if (!t.edge) targets.push(await t.serve(app));
  for (const target of targets) {
    const api = t.lib.bareClient(target, { headers: { 'x-h': 'default' } });
    for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
      const body = m === 'get' || m === 'delete' ? undefined : { a: LAO };
      const want = { m: m.toUpperCase(), id: `${LAO}/x`, q: { q: EMOJI, n: '1', b: 'true' }, h: 'one', b: body ?? null };
      eq(await api[m]('/users/:id', { ...OPTIONS, body }), want);
      const safe = await api.safe[m]('/users/:id', { ...OPTIONS, body });
      eq([safe.ok, safe.data, safe.error, safe.status, safe.headers instanceof Headers], [true, want, null, 200, true]);
    }
    is((await api.get('/users/1')).h, 'default');
    const error = await failsWith(() => api.get('/bad'), 422);
    eq(error.data, { why: LAO });
    const bad = await api.safe.get('/bad');
    eq([bad.ok, bad.data, bad.error, bad.status], [false, null, { why: LAO }, 422]);
    eq([await api.get('/none'), await api.get('/text')], [null, LAO]);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 20);
    const start = Date.now();
    is((await failsWith(() => api.get('/slow', { signal: stop.signal }), /abort/i)).name, 'AbortError');
    ok(Date.now() - start < 250);
  }
  const asked: string[] = [];
  const own = t.lib.bareClient('http://x.test/api/', { fetch: async (u: any, i: any) => { asked.push(`${i.method} ${u}`); return Response.json(1); } });
  await own.get('/a', { query: { z: 1 } });
  eq(asked, ['GET http://x.test/api/a?z=1']);
});
check({ covers: ['bareClient().{rpc,treaty}', 'bareRpc', 'bareRpc.{headers,fetch,transformer}', 'bareClient.transformer'], kind: 'basic', name: 'chained calls, rich types both ways' }, async (t) => {
  const { bareClient, bareRpc, bareTransformer } = t.lib;
  const app = await echo(t);
  const api = bareClient(app);
  for (const tree of [api.rpc, api.treaty, bareRpc(app)]) {
    const r = await tree.users({ id: LAO }).post({ body: { a: 1 }, query: { q: 1 }, headers: { 'x-h': 'h' } });
    eq([r.ok, r.status, r.data], [true, 200, { m: 'POST', id: LAO, q: { q: '1' }, h: 'h', b: { a: 1 } }]);
    eq([(await tree.users('7').get()).data.id, (await tree.users.$('8').get()).data.id, (await tree.bad.get()).error], ['7', '8', { why: LAO }]);
  }
  const seen: any[] = [];
  const own = bareRpc('http://x.test', { headers: { 'x-h': 'd' }, fetch: async (u: any, i: any) => { seen.push(String(u), new Headers(i.headers).get('x-h')); return Response.json(2); } });
  is((await own.a.b.get()).data, 2);
  eq(seen, ['http://x.test/a/b', 'd']);
  const value = { at: new Date(5), set: new Set([1n]) };
  const rich = await t.edge ? t.App : (await t.load('')).BareJS;
  const back = new rich().post('/r', async (c: any) => { const v = bareTransformer.deserialize(await c.req.json()); return bareTransformer.serialize({ same: v.at.getTime(), at: v.at, set: v.set }); });
  for (const r of [await bareClient(back, { transformer: bareTransformer }).post('/r', { body: value }), (await bareRpc(back, { transformer: bareTransformer }).r.post({ body: value })).data]) {
    eq(r, { same: 5, ...value });
  }
});
check({ covers: ['bareTransformer', 'bareTransformer.{serialize,deserialize}()'], kind: 'basic', name: 'Date, Map, Set, BigInt, RegExp and URL survive JSON' }, (t) => {
  const { serialize, deserialize } = t.lib.bareTransformer;
  const v = { d: new Date(0), m: new Map<any, any>([['k', new Set([1n])]]), r: /a\/b/gi, u: new URL('https://x.test/ລາວ'), n: null, a: [1, 'x', { deep: new Date(1) }], s: LAO };
  eq(deserialize(JSON.parse(JSON.stringify(serialize(v)))), v);
});
check({ covers: ['bareTransformer', 'bareTransformer.{serialize,deserialize}()'], kind: 'wrong-input', name: 'plain values stay; look-alike and prototype keys do no harm; bad dates and regex text do not hang' }, async (t) => {
  const { serialize, deserialize } = t.lib.bareTransformer;
  await each([...TEXTS, 0, -0, true, null, [], {}], (v) => eq(deserialize(JSON.parse(JSON.stringify(serialize(v)))), Object.is(v, -0) ? 0 : v));
  deserialize(JSON.parse('{"__proto__":{"x":1},"constructor":{"prototype":{"x":1}}}'));
  is(({} as any).x, undefined);
  await each(WRONG, (v) => { try { deserialize(serialize(v)); } catch (e) { ok(e instanceof Error); } });
});
check({ covers: ['bareClient', 'bareRpc', 'bareClient().{get,post,put,patch,delete}()', 'bareClient.{headers,fetch}'], kind: 'wrong-input', name: 'any text as parameter and query arrives as it is; never another path' }, async (t) => {
  const api = t.lib.bareClient(await echo(t));
  await each(sendable.filter(Boolean), async (s) => { const r = await api.get('/users/:id', { params: { id: s }, query: { s } }); eq([r.id, r.q.s], [s, s]); });
  for (const id of ['.', '..']) await failsWith(() => api.get('/users/:id', { params: { id } }), /path segment/);
  await failsWith(() => api.get('/users/:id', { headers: { 'x-h': 'a\r\nb: c' } }), /./);
  await each([null, undefined, {}, []], async (options: any) => ok(await api.safe.get('/text', options)));
  await each([0, false, '', null], async (body: any) => { const r = await api.safe.post('/users/1', { body }); ok(r.status === 200 || r.status >= 400); if (r.ok && body !== '') is(r.data.b, body); });
  await failsWith(() => t.lib.bareClient('http://127.0.0.1:1').get('/'), /./);
  await failsWith(() => t.lib.bareClient('not a url').get('/'), /./);
});
check({ covers: ['bareClient().ws()', 'bareClient().ws.{params,query,headers}'], kind: 'basic', name: 'a socket in memory and over the network' }, async (t) => {
  const { BareJS } = await t.load('');
  const got: any[] = [];
  const app = new BareJS().ws('/chat/:room', { open: (ws: any) => { ws.send(JSON.stringify({ room: ws.data.params.room })); }, message: (ws: any, m: any) => { ws.send(m); } });
  for (const target of [app, await t.serve(app)]) {
    const seen: any[] = []; const closed: number[] = [];
    const ws = t.lib.bareClient(target).ws('/chat/:room', { params: { room: LAO }, query: { q: 'x' } });
    let opened = false;
    ws.onOpen(() => { opened = true; ws.send({ a: LAO }); });
    const off = ws.onMessage((m: any) => seen.push(m));
    ws.onClose((code: number) => closed.push(code));
    await until(() => seen.length === 2);
    // In memory the first message can be handled before open() ran
    seen.sort((a, b) => Number('a' in a) - Number('a' in b));
    eq([opened, ws.readyState, seen[0].room, seen[1]], [true, 1, LAO, { a: LAO }]);
    off();
    ws.close(1000, 'bye');
    await until(() => closed.length === 1);
    got.push(closed[0]);
  }
  eq(got, [1000, 1000]);
});
check({ covers: ['bareClient().ws()'], kind: 'basic', name: 'a message sent before the socket is open waits, as in memory' }, async (t) => {
  const { BareJS } = await t.load('');
  const app = new BareJS().ws('/e', { message: (ws: any, m: any) => { ws.send(m); } });
  for (const target of [app, await t.serve(app)]) {
    const seen: any[] = [];
    const ws = t.lib.bareClient(target).ws('/e');
    t.cleanup(() => ws.close());
    ws.onMessage((m: any) => seen.push(m));
    ws.send('early');
    await until(() => seen.length === 1);
  }
});
check({ covers: ['bareClient().ws()', 'bareClient().ws.{params,query,headers}'], kind: 'wrong-input', name: 'unknown route closes; text is not changed; send after close throws' }, async (t) => {
  capture(t, 'error');
  const { BareJS } = await t.load('');
  const app = new BareJS().ws('/e', { message: (ws: any, m: any) => { ws.send(m); } });
  const codes: number[] = [];
  const none = t.lib.bareClient(app).ws('/none');
  none.onClose((c: number) => codes.push(c));
  await until(() => codes.length === 1);
  await failsWith(() => none.send('x'), /closed/);
  const ws = t.lib.bareClient(app).ws('/e');
  const seen: any[] = [];
  ws.onMessage((m: any) => seen.push(m));
  const texts = sendable.filter((s) => s !== '[]');
  for (const s of texts) ws.send(s);
  await until(() => seen.length === texts.length);
  eq(seen, texts);
});
main({ covers: ['ClientRequestOptions.{params,query,body,headers,signal}'], kind: 'basic', name: 'the options type is what the methods take' }, async (t) => {
  const { BareJS, bareClient } = t.lib;
  const app = new BareJS().post('/:id', async (c: any) => [c.params.id, c.query.q, await c.req.json(), c.req.headers.get('x-h')]);
  const signal = AbortSignal.timeout(5000);
  eq(await bareClient(app).post('/:id', { params: { id: 1 }, query: { q: LAO }, body: { a: 1 }, headers: { 'x-h': 'h' }, signal }), ['1', LAO, { a: 1 }, 'h']);
  await failsWith(() => bareClient(app).post('/:id', { params: { id: 1 }, signal: AbortSignal.abort() }), /abort/i);
});
// The headers option: a browser cannot set headers on a WebSocket, so it only works in memory
check({ covers: ['bareClient().ws.headers'], kind: 'basic', name: 'headers reach the handshake in memory' }, async (t) => {
  const { BareJS } = await t.load('');
  const app = new BareJS().use((c: any, n: any) => (c.req.headers.get('x-h') === '1' ? n() : c.status(401).json({}))).ws('/h', { open: (ws: any) => { ws.send('in'); }, message() {} });
  const seen: any[] = []; const closed: number[] = [];
  for (const headers of [{ 'x-h': '1' }, undefined]) {
    const ws = t.lib.bareClient(app).ws('/h', { headers });
    ws.onMessage((x: any) => seen.push(x));
    ws.onClose((c: number) => closed.push(c));
  }
  await until(() => seen.length + closed.length === 2);
  eq([seen, closed], [['in'], [1008]]);
});
