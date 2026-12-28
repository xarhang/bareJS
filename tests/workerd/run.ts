/**
 * Runs `barejs/edge` and the subpaths in workerd, the open-source runtime of Cloudflare Workers, on this machine and
 * without an account: `bun run build && bun add -d --no-save miniflare && bun run test:workerd`
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
// @ts-ignore: not in package.json, because it is 200 MB and only this test needs it
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';

const build = await Bun.build({ entrypoints: [join(import.meta.dir, 'app.ts')], target: 'browser', external: ['node:*'] });
if (!build.success) throw new AggregateError(build.logs, 'The Worker does not build');

const upstream = createServer((req, res) => {
  if (req.url === '/gzip') {
    const body = gzipSync('hello from upstream');
    res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip', 'content-length': body.length, etag: '"up"' }).end(body);
  } else if (req.url === '/empty') res.writeHead(204).end();
  else if (req.url === '/hook') res.writeHead(req.headers['x-bare-signature'] ? 200 : 400).end();
  else res.writeHead(200, { 'content-type': 'text/plain' }).end('plain upstream');
});
await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));

new WebSocketServer({ server: upstream }).on('connection', (ws) => ws.on('message', (data) => ws.send(`echo ${data}`)));

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true,
  script: await build.outputs[0]!.text(),
  // No nodejs_compat: the edge build must work without it
  compatibilityDate: '2026-12-01',
  cf: { colo: 'VTE' },
  d1Databases: ['DB'],
  kvNamespaces: ['KV'],
  bindings: { UPSTREAM: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` }
}));

let failed = 0;
let passed = 0;
const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, fn: () => Promise<void>) => { tests.push([name, fn]); };

let base = '';
const get = (path: string, init: RequestInit = {}) => fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(10_000), ...init });
const json = async (path: string, init?: RequestInit): Promise<any> => {
  const res = await get(path, init);
  const text = await res.text();
  assert.equal(res.status, 200, `${path}: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
};
const post = (body: any, headers: Record<string, string> = {}): RequestInit => ({ method: 'POST', body, headers });
const many = <T>(n: number, fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

test('routes, params and query', async () => {
  assert.equal(await (await get('/')).text(), 'hello');
  assert.deepEqual(await json('/user/42?a=1&b=%E0%BA%A5&__proto__=x'), { id: '42', q: { a: '1', b: 'ລ' } });
  assert.deepEqual(await json('//user//42/'), { id: '42', q: {} });
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await get('/sub/a')).headers.get('x-sub'), '1');
});
test('every subpath loads', async () => assert.deepEqual(await json('/loaded'), [true, true, true, true, true, true]));
test('replies of each kind', async () => {
  assert.deepEqual([...new Uint8Array(await (await get('/bytes')).arrayBuffer())], [1, 2, 255]);
  assert.equal((await get('/empty')).status, 204);
  assert.equal(await (await get('/html')).text(), '<p>&lt;script&gt;</p>');
  const moved = await get('/redirect');
  assert.deepEqual([moved.status, moved.headers.get('location')], [302, '/user/1']);
  assert.equal((await get('/problem')).headers.get('content-type'), 'application/problem+json; charset=utf-8');
  assert.equal(await (await get('/gen')).text(), 'a{"b":1}\n');
  assert.ok((await json('/health')).status);
  assert.ok((await json('/openapi')).openapi);
});
test('derive(), macro(), rpc() and docs()', async () => {
  assert.equal((await get('/extended/who')).status, 403);
  const me = { 'x-who': 'me' };
  assert.deepEqual(await json('/extended/who', { headers: me }), { who: 'me', checked: 'me', kv: null });
  assert.deepEqual(await json('/extended/rpc', post('{"jsonrpc":"2.0","method":"who","id":1}', { ...me, 'content-type': 'application/json' })), { jsonrpc: '2.0', result: 'me', id: 1 });
  const url = (await (await get('/extended/docs')).text()).match(/data-url="([^"]*)"/)![1]!;
  assert.deepEqual(Object.keys((await json(url)).paths), ['/extended/who', '/extended/rpc']);
  assert.equal((await json('/state')).disposed, 5);
});
test('errors do not show their message', async () => {
  const res = await get('/error');
  assert.equal(res.status, 500);
  assert.ok(!(await res.text()).includes('secret detail'));
  assert.equal((await get('/error/418')).status, 418);
});
test('HEAD', async () => {
  for (const path of ['/', '/user/1', '/gen', '/stream']) {
    const res = await get(path, { method: 'HEAD' });
    assert.deepEqual([path, res.status, await res.text()], [path, 200, '']);
  }
});
test('bodies', async () => {
  assert.deepEqual(await json('/json', post('{"a":[1],"__proto__":{"x":1}}')), { a: [1] });
  assert.equal((await get('/json', post('{bad'))).status, 400);
  assert.equal((await get('/json', post(`"${'a'.repeat(1024 * 1024 + 1)}"`))).status, 413);
  assert.deepEqual(await json('/form', post(new URLSearchParams([['a', '1'], ['a', '2']]))), { a: ['1', '2'], file: null });
  const form = new FormData();
  form.append('a', 'x');
  form.append('file', new File(['ສະບາຍດີ'], 'a.txt'));
  assert.deepEqual(await json('/form', post(form)), { a: ['x'], file: ['a.txt', 'ສະບາຍດີ'] });
});
test('schemas on routes', async () => {
  const send = (body: string) => post(body, { 'content-type': 'application/json' });
  assert.deepEqual(await json('/schema/7?tag=1&tag=2', send('{"name":"ab","role":"admin"}')), { id: 7, tag: [1, 2], body: { name: 'ab' } });
  for (const [path, body, code] of [
    ['/schema/x', '{"name":"ab"}', 'PARAMS_INVALID'], ['/schema/7?tag=x', '{"name":"ab"}', 'QUERY_INVALID'],
    ['/schema/7', '{"name":"a"}', 'VALIDATION_FAILED'], ['/schema/7', '{"name":"ab","mail":"a@b"}', 'VALIDATION_FAILED'], ['/schema-zod', '{"a":"no"}', 'VALIDATION_FAILED']
  ] as const) {
    const res = await get(path, send(body));
    assert.deepEqual([path, body, res.status, ((await res.json()) as any).code], [path, body, 400, code]);
  }
  assert.deepEqual(await json('/schema-zod', send('{"a":"ok"}')), { a: 'ok' });
  const refused = await get('/schema-reply');
  assert.equal(refused.status, 500);
  assert.ok(!(await refused.text()).includes('password'));
  assert.ok((await json('/openapi-routes')).post.requestBody);
});
test('cookies', async () => {
  const set = (await get('/cookie/set')).headers.getSetCookie();
  assert.equal(set.length, 2);
  const cookie = set.map((c) => c.split(';')[0]).join('; ');
  assert.deepEqual(await json('/cookie/get', { headers: { cookie } }), { s: 'ລາວ', p: '1' });
  assert.deepEqual(await json('/cookie/get', { headers: { cookie: 's=x.y' } }), { s: null, p: null });
});
test('a response object that is used again keeps no cookie of the last client', async () => {
  await get('/shared/a');
  assert.deepEqual((await get('/shared/b')).headers.getSetCookie().map((c) => c.split(';')[0]), ['who=b']);
});
test('replies of fetch()', async () => {
  for (const [name, status, body] of [['text', 200, 'plain upstream'], ['gzip', 200, 'hello from upstream'], ['empty', 204, '']] as const) {
    assert.equal(await (await get(`/proxy-plain/${name}`)).text(), body);
    const res = await get(`/proxy/${name}`, { headers: { origin: 'https://a.example' } });
    assert.deepEqual([name, res.status, await res.text()], [name, status, body]);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://a.example');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.getSetCookie().length, 1);
  }
});
test('cors() and csrf()', async () => {
  assert.equal((await get('/cors', { headers: { origin: 'https://a.example' } })).headers.get('access-control-allow-origin'), 'https://a.example');
  assert.equal((await get('/cors', { headers: { origin: 'https://b.example' } })).headers.get('access-control-allow-origin'), null);
  const pre = await get('/cors', { method: 'OPTIONS', headers: { origin: 'https://a.example', 'access-control-request-method': 'POST' } });
  assert.equal(pre.status, 204);
  assert.equal((await get('/csrf', post('', { origin: 'https://b.example', 'sec-fetch-site': 'cross-site' }))).status, 403);
});
test('logins', async () => {
  assert.equal((await get('/basic')).status, 401);
  assert.equal(await (await get('/basic', { headers: { authorization: `Basic ${btoa('a:b')}` } })).text(), 'in');
  const headers = { authorization: `Bearer ${await (await get('/token')).text()}` };
  assert.equal((await get('/me')).status, 401);
  assert.equal((await get('/me', { headers: { authorization: `${headers.authorization}x` } })).status, 401);
  assert.equal((await json('/me', { headers })).sub, 'u1');
  await get('/logout', { headers });
  assert.equal((await get('/me', { headers })).status, 401);
});
test('etag(), timeout(), tracing()', async () => {
  const tag = (await get('/etag')).headers.get('etag')!;
  assert.equal((await get('/etag', { headers: { 'if-none-match': tag } })).status, 304);
  assert.equal((await get('/timeout')).status, 408);
  assert.equal((await get('/traced')).status, 200);
});
test('rateLimit() and circuitBreaker()', async () => {
  for (const path of ['/limited', '/limited/d1']) {
    const all = await many(6, async () => (await get(path)).status);
    assert.deepEqual([path, all.filter((s) => s === 200).length, all.filter((s) => s === 429).length], [path, 2, 4]);
  }
  for (const status of [500, 500, 503]) assert.equal((await get('/breaker')).status, status);
});
test('ctx.ip is the address that Cloudflare reports', async () => {
  const res = await json('/ip', { headers: { 'x-forwarded-for': '6.6.6.6' } });
  assert.equal(res.cf, true);
  assert.notEqual(res.ip, '6.6.6.6');
});
test('work after the reply', async () => {
  await (await get('/defer')).text();
  await Bun.sleep(150);
  const { deferred, waited } = await json('/state');
  assert.deepEqual([deferred, waited], [1, 1]);
});
test('a stream stops when its client leaves', async () => {
  const before = (await json('/state')).cancelled;
  const leave = new AbortController();
  const res = await get('/stream', { signal: leave.signal });
  await res.body!.getReader().read();
  leave.abort();
  for (let i = 0; i < 40 && (await json('/state')).cancelled === before; i++) await Bun.sleep(50);
  assert.equal((await json('/state')).cancelled, before + 1);
});
test('d1Store()', async () => {
  assert.deepEqual((await many(20, () => json('/d1/incr/n'))).map((r) => r.count).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal((await many(10, (i) => json(`/d1/lock/l/t${i}`))).filter((r) => r.got).length, 1);
  const { v, keys } = await json('/d1/set/k');
  assert.deepEqual([v, keys.includes('k')], [{ v: 'ລາວ' }, true]);
});
test('d1Store(): many first requests at once', async () => {
  for (let round = 0; round < 5; round++) {
    assert.deepEqual((await many(20, () => json(`/d1/cold/t${round}`))).map((r) => r.count).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  }
});
test('d1Store(): the first client leaves while the table is made', async () => {
  for (let round = 0; round < 10; round++) {
    const leave = new AbortController();
    const first = get(`/d1/cold/left${round}`, { signal: leave.signal }).catch(() => {});
    setTimeout(() => leave.abort(), round);
    await Bun.sleep(round);
    assert.ok((await json(`/d1/cold/left${round}`)).count > 0);
    await first;
  }
});
test('d1Store(): works on after the request that was making the table has ended', async () => {
  const leave = new AbortController();
  const first = get('/d1/slow/ended', { signal: leave.signal }).catch(() => {});
  await Bun.sleep(40);
  const waiting = many(3, () => json('/d1/slow/ended'));
  await Bun.sleep(40);
  leave.abort();
  await first;
  await waiting;
  assert.ok((await json('/d1/slow/ended')).count >= 4);
});
test('kvStore()', async () => assert.deepEqual(await json('/kv'), { value: { n: 1 }, refused: true }));
test('idempotency()', async () => {
  for (const path of ['/once', '/once/d1']) {
    const init = post('{"a":1}', { 'idempotency-key': 'k1' });
    const all = await many(8, async () => (await get(path, init)).status);
    assert.deepEqual([path, all.filter((s) => s === 200).length, all.filter((s) => s === 409).length], [path, 1, 7]);
    const again = await get(path, init);
    assert.deepEqual([again.status, again.headers.get('x-idempotent-replayed')], [200, 'true']);
  }
});
test('cache() with the cache of the platform', async () => {
  const path = `/cached?x=${Date.now()}`;
  const first = await json(path);
  assert.deepEqual(await json(path), first);
  const login = await json(path, { headers: { authorization: 'Bearer x' } });
  assert.notDeepEqual(login, first);
});
test('defineWorkflow() on D1', async () => {
  const { first, again, status } = await json('/workflow/r1');
  assert.deepEqual([first, status], [again, 'completed']);
  assert.equal(first.b, 'done');
});
test('one workflow run from many requests', async () => {
  assert.equal(new Set((await many(6, () => json('/workflow-shared/r1'))).map((r) => r.out)).size, 1);
});
test('memory, queue, JSX', async () => {
  assert.deepEqual(await json('/memory'), { found: true });
  assert.deepEqual(await json('/queue'), [{ n: 1 }, { n: 1 }]);
  assert.deepEqual(await json('/jsx'), { out: '<p>&lt;b&gt;</p>' });
  assert.match(await (await get('/jsx-stream')).text(), /wait[\s\S]*<i>late<\/i>/);
});
test('MCP and metrics', async () => {
  const res = await get('/mcp', post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } }),
    { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }));
  assert.equal(res.status, 200);
  assert.match(await res.text(), /workerd/);
  assert.match(await (await get('/metrics')).text(), /http_/);
});
test('metrics() after clients left before the reply', async () => {
  for (let i = 0; i < 3; i++) await assert.rejects(get('/never', { signal: AbortSignal.timeout(30) }));
  await Bun.sleep(100);
  assert.match(await (await get('/metrics')).text(), /in_flight\S* 0\n/);
});
test('webhooks', async () => {
  const { header } = await json('/hook/sign?body=%7B%7D');
  assert.deepEqual(await json('/hook', post('{}', { 'x-bare-signature': header })), { got: '{}' });
  assert.equal((await get('/hook', post('{ }', { 'x-bare-signature': header }))).status, 401);
  assert.deepEqual(await json('/hook/send'), { blocked: true, sent: { ok: true, status: 200, attempts: 1 } });
});
test('WebSockets', async () => {
  for (const path of ['/ws', '/ws/headers', '/ws/proxy', '/ws/traced']) {
    const ws = new WebSocket(base.replace('http', 'ws') + path);
    const reply = await new Promise((resolve, reject) => {
      ws.onopen = () => ws.send('hi');
      ws.onmessage = (e) => resolve(e.data);
      ws.onerror = () => reject(new Error(`${path}: the connection failed`));
      ws.onclose = (e) => reject(new Error(`${path}: closed with ${e.code}`));
    });
    ws.close();
    assert.equal(reply, 'echo hi');
  }
  assert.match(await (await get('/metrics')).text(), /in_flight\S* 0\n/);
});
test('Cloudflare Pages adapter', async () => {
  const headers = { 'x-pages': '1' };
  assert.deepEqual(await json('/user/7', { headers }), { id: '7', q: {} });
  assert.equal(await (await get('/defer', { headers })).text(), 'ok');
});

try {
  base = (await mf.ready).origin;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
      console.log(`ok   ${name}`);
    } catch (err: any) {
      failed++;
      console.log(`FAIL ${name}\n     ${err?.message ?? err}`);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed (workerd)`);
} finally {
  await mf.dispose();
  upstream.close();
}
process.exit(failed ? 1 : 0);
