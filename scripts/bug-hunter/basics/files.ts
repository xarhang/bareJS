/** Files, compression, ETag, HTTP cache, HTML, JSX and the static site generator. */
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { LAO, TEXTS, WRONG, checksOf, each, env, eq, failsWith, is, ok, sleep, through, wrongOptions, type Tools } from './lib.ts';

const main = checksOf('');
const TEXT = `${LAO} 0123456789`;
const BYTES = Buffer.from(TEXT);
const site = (t: Tools): string => {
  const dir = t.tmp();
  const root = join(dir, 'www');
  mkdirSync(join(root, 'sub'), { recursive: true });
  for (const [name, text] of [['index.html', '<h1>home</h1>'], ['a.txt', TEXT], [`${LAO}.txt`, LAO], ['sub/index.html', 'sub'], ['app.html', 'spa'], ['data.json', '{}'], ['.env', 'hidden']]) writeFileSync(join(root, name!), text!);
  writeFileSync(join(dir, 'secret.txt'), 'SECRET');
  symlinkSync(join(dir, 'secret.txt'), join(root, 'link.txt'));
  return root;
};
const get = (headers: Record<string, string> = {}, method = 'GET'): RequestInit => ({ method, headers });

// ── staticFile and file ─────────────────────────────────────────────────────
main({ covers: ['staticFile', 'staticFile.{maxAge,etag,spa,spaFallback}'], kind: 'basic', name: 'files, types, 304, ranges, HEAD, SPA fallback' }, async (t) => {
  const root = site(t);
  const app = (o?: any) => new t.App().use(t.lib.staticFile(root, o)).get('/api', () => 'api');
  const a = app({ maxAge: 60 });
  const r = await a.request('/a.txt');
  eq([r.status, r.headers.get('content-type')!.split(';')[0], r.headers.get('cache-control')?.includes('max-age=60'), await r.text()], [200, 'text/plain', true, TEXT]);
  const tag = r.headers.get('etag')!;
  is((await a.request('/a.txt', get({ 'if-none-match': tag }))).status, 304);
  const part = await a.request('/a.txt', get({ range: 'bytes=-10' }));
  eq([part.status, part.headers.get('content-range'), await part.text()], [206, `bytes ${BYTES.length - 10}-${BYTES.length - 1}/${BYTES.length}`, '0123456789']);
  const head = await a.request('/a.txt', get({}, 'HEAD'));
  eq([head.status, head.headers.get('content-length'), await head.text()], [200, String(BYTES.length), '']);
  eq([(await (await a.request('/')).text()), await (await a.request(`/${encodeURIComponent(LAO)}.txt`)).text(), await (await a.request('/api')).json().catch(() => 'api')], ['<h1>home</h1>', LAO, 'api']);
  is((await a.request('/none')).status, 404);
  is((await app({ etag: false }).request('/a.txt')).headers.get('etag'), null);
  is(await (await app({ spa: true }).request('/some/page')).text(), '<h1>home</h1>');
  is(await (await app({ spa: true, spaFallback: 'app.html' }).request('/some/page')).text(), 'spa');
  is((await app({ spa: true }).request('/some/page', get({}, 'POST'))).status, 404);
});
main({ covers: ['staticFile.precompressed'], kind: 'basic', name: 'sends the .br or .gz file only to a client that accepts it' }, async (t) => {
  const root = t.tmp();
  for (const [name, text] of [['a.txt', TEXT], ['a.txt.br', 'as br'], ['a.txt.gz', 'as gz']] as const) writeFileSync(join(root, name), text);
  const send = async (o: any, accept: string) => {
    const r = await new t.App().use(t.lib.staticFile(root, o)).request('/a.txt', { headers: { 'accept-encoding': accept } });
    return [r.headers.get('content-encoding'), await r.text()];
  };
  eq(await send({ precompressed: true }, 'gzip, br'), ['br', 'as br']);
  eq(await send({ precompressed: true }, 'gzip'), ['gzip', 'as gz']);
  eq(await send({ precompressed: true }, 'identity'), [null, TEXT]);
  eq(await send({}, 'gzip, br'), [null, TEXT]);
});
main({ covers: ['staticFile.cacheMetadata', 'staticFile.cacheMetadata.{maxEntries,ttlMs}'], kind: 'basic', name: 'a changed file is seen after the time to live' }, async (t) => {
  const root = site(t);
  const app = new t.App().use(t.lib.staticFile(root, { cacheMetadata: { ttlMs: 60, maxEntries: 1 } }));
  const text = async (p: string) => (await app.request(p)).text();
  is(await text('/a.txt'), TEXT);
  await sleep(80);
  writeFileSync(join(root, 'a.txt'), 'new text');
  is(await text('/a.txt'), 'new text');
  unlinkSync(join(root, 'data.json'));
  await text('/index.html');
  is((await app.request('/data.json')).status, 404);
  is(await (await new t.App().use(t.lib.staticFile(root, { cacheMetadata: true })).request('/a.txt')).text(), 'new text');
});
main({ covers: ['staticFile', 'staticFile.{maxAge,etag,cacheMetadata,spa,spaFallback}', 'staticFile.cacheMetadata.{maxEntries,ttlMs}'], kind: 'attack', name: 'nothing outside the directory: dot segments, links, NUL, encodings' }, async (t) => {
  const root = site(t);
  for (const o of [{}, { spa: true }, { cacheMetadata: true }]) {
    const app = new t.App().use(t.lib.staticFile(root, o));
    await each(['/link.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/sub/..%2f..%2fsecret.txt', '/%5c..%5csecret.txt', '/a.txt%00', '/%zz', `/${'../'.repeat(9)}etc/passwd`, `/${'x'.repeat(5000)}`, '//etc/passwd', '/.env', ...TEXTS.filter((s) => s !== '\ud800').map((s) => `/${encodeURIComponent(s)}`)], async (p) => {
      const r = await app.request(p);
      const body = await r.text();
      ok(r.status < 500 && !/SECRET|root:|hidden/.test(body), `${r.status} ${body.slice(0, 80)}`);
    });
    await each(['bytes=', 'bytes=9-1', 'bytes=999-', 'x=0-1', 'bytes=0-0,2-3', 'bytes=-0', `bytes=${'9'.repeat(400)}-`], async (range) => ok([200, 206, 416].includes((await app.request('/a.txt', get({ range }))).status)));
  }
});
main({ covers: ['staticFile', 'staticFile.{maxAge,etag,cacheMetadata,spa,spaFallback}', 'staticFile.cacheMetadata.{maxEntries,ttlMs}'], kind: 'wrong-input', name: 'wrong options are refused or answer' }, async (t) => {
  const root = site(t);
  const go = (o: any) => new t.App().use(t.lib.staticFile(root, o)).request('/a.txt');
  // Text with other letters as maxAge cannot be a header value: a 500, not a file with a wrong header
  await wrongOptions(['maxAge', 'etag', 'cacheMetadata'], go, { allow: [500] });
  for (const o of ['maxEntries', 'ttlMs']) await each(WRONG, async (v) => ok((await go({ cacheMetadata: { [o]: v } })).status < 500));
  for (const spaFallback of ['../secret.txt', '/etc/passwd', 'none.html', '\0', LAO]) { let r: Response; try { r = await new t.App().use(t.lib.staticFile(root, { spa: true, spaFallback })).request('/x/y'); } catch (e) { ok(e instanceof Error); continue; } ok(!/SECRET|root:/.test(await r.text())); }
  is((await new t.App().use(t.lib.staticFile(join(root, 'none'))).request('/a.txt')).status, 404);
});
main({ covers: ['file', 'file.{root,type,download,cacheControl,headers,status,request}'], kind: 'basic', name: 'a file as a response with each option' }, async (t) => {
  const root = site(t);
  const { file } = t.lib;
  const r = file(join(root, 'a.txt'));
  eq([r.status, r.headers.get('content-type')!.split(';')[0], await r.text()], [200, 'text/plain', TEXT]);
  const own = file('a.txt', { root, type: 'x/y', download: `${LAO}.txt`, cacheControl: 'no-store', headers: { 'x-a': '1' }, status: 203 });
  eq([own.status, own.headers.get('content-type'), own.headers.get('cache-control'), own.headers.get('x-a')], [203, 'x/y', 'no-store', '1']);
  const disposition = own.headers.get('content-disposition')!;
  ok(disposition.startsWith('attachment') && disposition.includes(encodeURIComponent(LAO)));
  ok(file('a.txt', { root, download: true }).headers.get('content-disposition').includes('a.txt'));
  const part = file('a.txt', { root, request: new Request('http://x.test', { headers: { range: 'bytes=0-4' } }) });
  eq([part.status, part.headers.get('content-range'), Buffer.from(await part.arrayBuffer())], [206, `bytes 0-4/${BYTES.length}`, BYTES.subarray(0, 5)]);
  is(file('a.txt', { root, request: new Request('http://x.test', { headers: { range: 'bytes=999-' } }) }).status, 416);
});
main({ covers: ['file', 'file.{root,type,download,cacheControl,headers,status,request}'], kind: 'wrong-input', name: 'missing files, ways out of the root and line breaks in names' }, async (t) => {
  const root = site(t);
  const { file } = t.lib;
  const status = async (p: any, o: any = { root }) => { let r: Response; try { r = file(p, o); } catch (e: any) { is(e instanceof Error, true); return e.status ?? 0; } ok(!/SECRET|root:/.test(await r.text())); return r.status; };
  await each(['none.txt', '../secret.txt', 'link.txt', '/etc/passwd', 'a.txt\0', '', '.', 'sub', ...TEXTS], async (p) => ok([0, 400, 403, 404].includes(await status(p)), String(await status(p))));
  await each([undefined, null, 5, {}], async (p) => ok(await status(p) !== 200));
  await each(TEXTS, (s) => { let r: Response; try { r = file('a.txt', { root, download: s || 'x' }); } catch (e) { ok(e instanceof Error); return; } is(r.headers.get('x-injected'), null); return r.body?.cancel(); });
  for (const o of ['type', 'cacheControl', 'headers', 'status', 'request', 'download']) await each(WRONG, async (v) => { await status('a.txt', { root, [o]: v }); });
});

// ── compress, etag, cache ───────────────────────────────────────────────────
const BIG = LAO.repeat(500);
// Older runtimes have no zstd
const decode: Record<string, (b: Buffer) => Buffer> = { gzip: zlib.gunzipSync, br: zlib.brotliDecompressSync, zstd: zlib.zstdDecompressSync };
const best = zlib.zstdDecompressSync === undefined ? 'br' : 'zstd';
main({ covers: ['compress', 'compress.{minSize,maxSize,level,encodings}'], kind: 'basic', name: 'negotiates, and the body decodes to the same text' }, async (t) => {
  const go = (o: any, accept = 'gzip, br, zstd', body = BIG) => through(t, t.lib.compress(o), get({ 'accept-encoding': accept }), (c: any) => c.text(body));
  for (const e of new Set(['gzip', 'br', best])) {
    const r = await go({}, e);
    is(r.headers.get('content-encoding'), e);
    ok(r.headers.get('vary')?.toLowerCase().includes('accept-encoding'));
    is(decode[e]!(Buffer.from(await r.arrayBuffer())).toString(), BIG);
  }
  const which = async (o: any, accept?: string, body?: string) => (await go(o, accept, body)).headers.get('content-encoding');
  eq([await which({}), await which({ encodings: ['br', 'gzip'] }), await which({ encodings: ['gzip'] }, 'br'), await which({}, 'identity'), await which({}, 'gzip;q=0')], [best, 'br', null, null, null]);
  eq([await which({}, 'gzip', 'x'.repeat(1000)), await which({ minSize: 10 }, 'gzip', 'x'.repeat(50)), await which({ maxSize: 100 }, 'gzip')], [null, 'gzip', null]);
  const size = async (level: number) => (await (await go({ level }, 'gzip', Array.from({ length: 4000 }, (_, i) => i * i).join())).arrayBuffer()).byteLength;
  ok(await size(9) < await size(1));
});
main({ covers: ['compress', 'compress.{minSize,maxSize,level,encodings}'], kind: 'wrong-input', name: 'strange options and Accept-Encoding keep the text readable' }, async (t) => {
  const read = async (o: any, accept: string) => { const r = await through(t, t.lib.compress(o), get({ 'accept-encoding': accept }), (c: any) => c.text(BIG)); const b = Buffer.from(await r.arrayBuffer()); const e = r.headers.get('content-encoding'); is((e ? decode[e]!(b) : b).toString(), BIG); return r; };
  for (const o of ['minSize', 'maxSize', 'encodings']) await each(WRONG, async (v) => { try { await read({ [o]: v }, 'gzip'); } catch (e: any) { ok(e?.code !== 'ERR_ASSERTION', e.message); } });
  await each(['', '*', 'gzip;q=x', ',,,', 'GZIP', 'deflate', 'x'.repeat(5000), 'gzip;q=1.0;q=0'], (a) => read({}, a));
});
checksOf('', 'edge', 'etag')({ covers: ['etag', 'etag.{weak,retainedHeaders,maxSize}'], kind: 'basic', name: 'same body, same tag; 304 keeps the headers asked for' }, async (t) => {
  const app = (o?: any) => new t.App().use(t.lib.etag(o)).get('/', () => new Response(BIG, { headers: { 'x-keep': '1' } }));
  const r = await app().request('/');
  const tag = r.headers.get('etag')!;
  ok(/^W\/"[^"]+"$/.test(tag) && await r.text() === BIG);
  is((await app().request('/')).headers.get('etag'), tag);
  const same = await app({ retainedHeaders: ['x-keep'] }).request('/', get({ 'if-none-match': `"x", ${tag}` }));
  eq([same.status, same.headers.get('x-keep'), await same.text()], [304, '1', '']);
  is((await app().request('/', get({ 'if-none-match': '"x"' }))).status, 200);
  ok(/^"[^"]+"$/.test((await app({ weak: false }).request('/')).headers.get('etag')!));
  const large = await app({ maxSize: 10 }).request('/');
  eq([large.headers.get('etag'), await large.text()], [null, BIG]);
});
checksOf('', 'edge', 'etag')({ covers: ['etag', 'etag.{weak,retainedHeaders,maxSize}'], kind: 'wrong-input', name: 'strange options and If-None-Match answer 200 or 304' }, async (t) => {
  const go = (o: any, v: string) => through(t, t.lib.etag(o), get({ 'if-none-match': v }));
  await each(['', '*', '"', 'W/', ',,,', 'x'.repeat(9000), '"a"b"'], async (v) => ok([200, 304].includes((await go({}, v)).status)));
  await wrongOptions(['weak', 'retainedHeaders', 'maxSize'], (o) => go(o, '*'), { allow: [500] });
});
checksOf('cache')({ covers: ['cache', 'cache.{cacheName,cache,cacheControl,vary,keyGenerator,wait,cacheableStatuses}'], kind: 'basic', name: 'second answer from the cache; key, statuses, headers' }, async (t) => {
  // In development a hit runs the handler again to compare
  env(t, 'NODE_ENV', 'production');
  const store = new Map<string, Response>();
  let puts = 0;
  const own = { match: async (r: any) => store.get(r.url ?? r)?.clone(), put: async (r: any, res: Response) => { await sleep(5); puts++; store.set(r.url ?? r, res.clone()); } };
  let n = 0;
  const app = (o: any = {}, status = 200) => new t.App().use(t.lib.cache({ cache: own, wait: true, ...o })).all('/*', (c: any) => c.status(status).json(++n));
  const a = app({ cacheControl: 'max-age=9', vary: ['X-A', 'X-B'] });
  const one = await a.request('/a');
  eq([await one.json(), one.headers.get('cache-control'), one.headers.get('vary')], [1, 'max-age=9', 'X-A, X-B']);
  eq([await (await a.request('/a')).json(), puts], [1, 1]);
  is(await (await a.request('/a', { method: 'POST' })).json(), 2);
  is(await (await a.request('/b')).json(), 3);
  const keyed = app({ keyGenerator: () => 'http://key.test/' });
  is(await (await keyed.request('/k1')).json(), await (await keyed.request('/k2')).json());
  const missing = app({}, 404);
  ok(await (await missing.request('/m')).json() !== await (await missing.request('/m')).json());
  const kept = app({ cacheableStatuses: [404] }, 404);
  const first = await kept.request('/n');
  eq([first.status, await first.json()], [404, await (await kept.request('/n')).json()]);
  const later = app({ wait: false });
  const before = puts;
  await later.request('/w');
  is(puts, before);
  await sleep(20);
  is(puts, before + 1);
  // The Web Cache API by name
  const old = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const names: string[] = [];
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async (x: string) => { names.push(x); return own; } } });
  t.cleanup(() => { if (old) Object.defineProperty(globalThis, 'caches', old); else delete (globalThis as any).caches; });
  is((await app({ cache: undefined, cacheName: LAO }).request('/z')).status, 200);
  ok(names.length > 0 && names.every((x) => x === LAO));
});
checksOf('cache')({ covers: ['cache', 'cache.{cacheName,cache,cacheControl,vary,keyGenerator,wait,cacheableStatuses}'], kind: 'wrong-input', name: 'a cache that fails and strange options still answer; private answers are not shared' }, async (t) => {
  await each([{ match: async () => { throw new Error('x'); }, put: async () => {} }, { match: async () => undefined, put: async () => { throw new Error('x'); } }, null], async (cache: any) => is((await through(t, t.lib.cache({ cache, wait: true }))).status, 200));
  const store = new Map<string, Response>();
  const cache = { match: async (r: any) => store.get(r.url ?? r)?.clone(), put: async (r: any, res: Response) => { store.set(r.url ?? r, res.clone()); } };
  await wrongOptions(['cacheName', 'cacheControl', 'vary', 'wait', 'cacheableStatuses'], (o) => { store.clear(); return through(t, t.lib.cache({ cache, ...o })); }, { allow: [500] });
  for (const [init, headers] of [[get({ authorization: 'x' }), {}], [get(), { 'set-cookie': 'sid=1' }], [get(), { 'cache-control': 'private' }], [get(), { vary: '*' }]] as const) {
    store.clear();
    await through(t, t.lib.cache({ cache, wait: true }), init, () => new Response('x', { headers }));
    is(store.size, 0, JSON.stringify([init, headers]));
  }
});

// ── HTML and JSX ────────────────────────────────────────────────────────────
const HTML = '<a href="x" title=\'y\'>&</a>';
const ESCAPED = '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;';
checksOf('', 'edge', 'html')({ covers: ['escapeHtml', 'html', 'raw', '{html,raw}().value', '{html,raw}().{toString,toResponse}()'], kind: 'basic', name: 'values are escaped, trusted markup is not' }, async (t) => {
  const { html, raw, escapeHtml } = t.lib;
  is(escapeHtml(HTML).replace(/&#x27;/g, '&#39;'), ESCAPED);
  const page = html`<p title="${HTML}">${raw('<b>1</b>')}${[1, html`<i>${'<'}</i>`]}${null}${undefined}${false}${LAO}</p>`;
  is(page.value.replace(/&#x27;/g, '&#39;'), `<p title="${ESCAPED}"><b>1</b>1<i>&lt;</i>${LAO}</p>`);
  is(String(page), page.value);
  for (const node of [page, raw(page.value)]) {
    const r = node.toResponse(201, { 'x-a': '1' });
    eq([r.status, r.headers.get('content-type'), r.headers.get('x-a'), await r.text()], [201, 'text/html; charset=utf-8', '1', page.value]);
    is(node.toString(), page.value);
  }
  is((await html`x`.toResponse()).status, 200);
});
checksOf('', 'edge', 'html')({ covers: ['escapeHtml', 'html', 'raw'], kind: 'wrong-input', name: 'no value becomes markup, not even one that looks trusted' }, async (t) => {
  const { html, raw, escapeHtml } = t.lib;
  await each([...TEXTS, ...WRONG], (v: any) => { const s = String(html`<p>${v}</p>`); ok(!s.slice(3, -4).includes('<'), s.slice(0, 80)); });
  is(String(html`${{ value: '<b>', toString: () => '<b>' }}`).includes('<b>'), false);
  is(String(html`${JSON.parse('{"value":"<b>","__raw":true}')}`).includes('<b>'), false);
  is(escapeHtml(''), '');
  is(String(raw('')), '');
});
checksOf('html')({ covers: ['RAW_BRAND'], kind: 'basic', name: 'marks trusted markup' }, (t) => { const { html, raw, RAW_BRAND } = t.lib; ok(typeof RAW_BRAND === 'symbol' && raw('x')[RAW_BRAND] === true && html`x`[RAW_BRAND] === true); });
checksOf('jsx')({ covers: ['jsx', 'Fragment', 'JSX_BRAND', 'escapeHtml', 'raw', 'raw().value', 'raw().{toString,toResponse}()', 'renderToString', 'htmlResponse'], kind: 'basic', name: 'elements, components, fragments, async, trusted markup' }, async (t) => {
  const { jsx, Fragment, JSX_BRAND, escapeHtml, raw, renderToString, htmlResponse } = t.lib;
  const Hi = async ({ name, children }: any) => jsx('p', { class: 'c', children: [name, children] });
  const tree = jsx(Fragment, { children: [jsx(Hi, { name: HTML, children: raw('<b>1</b>') }), jsx('input', { disabled: true, hidden: false, value: '"', title: LAO }), jsx('br', null), 0, null, false] });
  is(tree[JSX_BRAND], true);
  const out = (await renderToString(tree)).replace(/&#x27;/g, '&#39;');
  ok(out.startsWith(`<p class="c">${ESCAPED}<b>1</b></p>`), out);
  ok(/<input disabled(="")? value="&quot;" title="ສະບາຍດີ ນ້ຳ" ?\/?><br ?\/?>0$/.test(out), out);
  const r = await htmlResponse(jsx('i', {}), 202, { 'x-a': '1' });
  eq([r.status, r.headers.get('content-type'), r.headers.get('x-a'), (await r.text()).replace('<!DOCTYPE html>', '')], [202, 'text/html; charset=utf-8', '1', '<i></i>']);
  is(escapeHtml('<'), '&lt;');
  const node = raw('<b>');
  eq([node.value, node.toString(), await node.toResponse().text()], ['<b>', '<b>', '<b>']);
});
checksOf('jsx')({ covers: ['Suspense', 'renderToReadableStream', 'streamResponse'], kind: 'basic', name: 'the fallback comes first, the content later' }, async (t) => {
  const { jsx, Suspense, renderToReadableStream, streamResponse } = t.lib;
  const Slow = async () => { await sleep(30); return jsx('b', { children: LAO }); };
  const tree = () => jsx('div', { children: [jsx(Suspense, { fallback: 'wait', children: jsx(Slow, {}) }), 'after'] });
  const parts: string[] = [];
  const decoder = new TextDecoder();
  for await (const c of renderToReadableStream(tree())) parts.push(decoder.decode(c, { stream: true }));
  const all = parts.join('');
  ok(parts.length > 1 && all.indexOf('wait') < all.indexOf('after') && all.indexOf('after') < all.indexOf(LAO), all);
  const r = streamResponse(tree(), 201, { 'x-a': '1' });
  eq([r.status, r.headers.get('content-type'), r.headers.get('x-a')], [201, 'text/html; charset=utf-8', '1']);
  ok((await r.text()).includes(LAO));
});
checksOf('jsx')({ covers: ['jsx', 'Fragment', 'Suspense', 'escapeHtml', 'raw', 'renderToString', 'renderToReadableStream', 'htmlResponse', 'streamResponse'], kind: 'wrong-input', name: 'text, attribute values and names never become markup; an error in a component is an error' }, async (t) => {
  const { jsx, Fragment, Suspense, renderToString, htmlResponse, renderToReadableStream } = t.lib;
  await each([...TEXTS, ...WRONG], async (v: any) => {
    for (const node of [v, jsx('p', { children: v, title: v }), jsx(Fragment, { children: v })]) {
      let s: string; try { s = await renderToString(node); } catch (e) { ok(e instanceof Error); continue; }
      ok(!s.includes('<script') && !s.includes('<etc'), s.slice(0, 80));
    }
  });
  for (const key of ['a"><script>x', 'a b', 'onclick=x ', '']) { let s = ''; try { s = await renderToString(jsx('p', { [key]: 'v' })); } catch { continue; } ok(!s.includes('<script'), s); }
  for (const tag of ['p><script>', 'a b', '']) { let s = ''; try { s = await renderToString(jsx(tag, {})); } catch { continue; } ok(!s.includes('<script>'), s); }
  const Bad = () => { throw new Error('in component'); };
  await failsWith(() => renderToString(jsx(Bad, {})), /in component/);
  await failsWith(() => htmlResponse(jsx(Bad, {})), /in component/);
  let text = '';
  try { text = await new Response(renderToReadableStream(jsx(Suspense, { fallback: 'wait', children: jsx(async () => { throw new Error('later'); }, {}) }))).text(); } catch (e) { ok(e instanceof Error); }
  ok(!text || text.includes('wait'));
});

// ── ssg ─────────────────────────────────────────────────────────────────────
const pages = (t: Tools) => new t.App().get('/', () => new Response('home', { headers: { 'content-type': 'text/html' } })).get('/about', () => new Response(LAO, { headers: { 'content-type': 'text/html' } }))
  .get('/data', (c: any) => c.json({ host: new URL(c.req.url).origin })).get('/p/:id', (c: any) => new Response(c.params.id, { headers: { 'content-type': 'text/html' } })).get('/gone', (c: any) => c.status(404).json({})).post('/x', () => 1);
checksOf('ssg')({ covers: ['toSSG', 'toSSG.{dir,routes,dirIndex,fs,origin}'], kind: 'basic', name: 'writes each static GET route' }, async (t) => {
  const dir = join(t.tmp(), 'out');
  const r = await t.lib.toSSG(pages(t), { dir, routes: ['/p/one'], origin: 'https://site.test' });
  eq([r.success, r.files.length, readdirSync(dir, { recursive: true }).map(String).sort()], [true, 4, ['about.html', 'data.json', 'index.html', 'p', 'p/one.html']]);
  eq([readFileSync(join(dir, 'about.html'), 'utf8'), JSON.parse(readFileSync(join(dir, 'data.json'), 'utf8')).host], [LAO, 'https://site.test']);
  const written: string[] = []; const made: string[] = [];
  await t.lib.toSSG(pages(t), { dir: 'mem', dirIndex: true, fs: { mkdir: async (p: string) => { made.push(p); }, writeFile: async (p: string) => { written.push(p); } } });
  eq(written.sort(), ['mem/about/index.html', 'mem/data.json', 'mem/index.html']);
  ok(made.includes('mem/about'));
});
checksOf('ssg')({ covers: ['toSSG', 'toSSG.{dir,routes,dirIndex,fs,origin}'], kind: 'wrong-input', name: 'no file outside the directory; a disk error is reported' }, async (t) => {
  const base = t.tmp();
  const app = new t.App().get('/*', () => new Response('x', { headers: { 'content-type': 'text/html' } }));
  await each(['/../x', '/%2e%2e/x', '/a/../../x', '/..%2fx', '/a\0', '/\\..\\x', ...TEXTS.filter((s) => s !== '\ud800')], async (p) => { await t.lib.toSSG(app, { dir: join(base, 'out'), routes: [p] }); eq(readdirSync(base).filter((f) => f !== 'out'), []); });
  const r = await t.lib.toSSG(pages(t), { fs: { mkdir: async () => {}, writeFile: async () => { throw new Error('full'); } } });
  eq([r.success, r.error.message], [false, 'full']);
  const bad = await t.lib.toSSG(pages(t), { dir: join(base, 'out'), origin: 'nonsense' });
  is(bad.success, false);
});
checksOf('cache')({ covers: ['cache.{ignoreHeaders,ignoreValues}'], kind: 'basic', name: 'an unknown header and a value of earlier middleware keep a reply out of the cache, unless they are ignored' }, async (t) => {
  env(t, 'NODE_ENV', 'production');
  const count = async (options: any, headers: Record<string, string>, handler: (c: any) => unknown) => {
    const store = new Map<string, Response>();
    const own = { match: async (r: any) => store.get(r.url ?? r)?.clone(), put: async (r: any, res: Response) => { store.set(r.url ?? r, res.clone()); } };
    let n = 0;
    const app = new t.App().use((c: any, next: any) => { c.set('tenant', 'a'); return next(); }).use(t.lib.cache({ cache: own, wait: true, ...options })).get('/a', (c: any) => { n++; return c.json(handler(c)); });
    for (let i = 0; i < 2; i++) is((await app.request('/a', { headers })).status, 200);
    return n;
  };
  const plain = () => 1;
  const tenant = (c: any) => c.get('tenant');
  is(await count({}, {}, plain), 1);
  is(await count({}, { 'x-team': 'a' }, plain), 2);
  is(await count({ ignoreHeaders: ['X-Team'] }, { 'x-team': 'a' }, plain), 1);
  is(await count({}, {}, tenant), 2);
  is(await count({ ignoreValues: ['tenant'] }, {}, tenant), 1);
});
