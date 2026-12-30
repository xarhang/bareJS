/** Static files, `file()`, `cache()`, HTML output and `toSSG()`: exactly the thing that was asked for, and only for those who may have it. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import type { Rng } from '../../prng.ts';
import { fail, sleep, text, type Area } from '../core.ts';
import { exchange, header, headerSafe, oneLine, rawRequest } from '../net.ts';

interface FileReq { do: 'get' | 'grow' | 'relink' | 'remove'; method: string; path: string; token: boolean; range: string; inm: string; accept?: string }
interface StaticCase { kind: 'static'; net: boolean; guard: 'route' | 'path' | 'exact' | 'none'; mount: 'use' | 'route'; spa: boolean; meta: boolean; etag: boolean; /** With `precompressed`, alone or behind `compress()` */ pre?: 'alone' | 'compress'; gets: FileReq[] }
interface FileCase { kind: 'file'; net: boolean; via: 'param' | 'star' | 'query' | 'direct'; download: boolean; names: Array<{ method: string; name: string; range: string; title: string }> }
type Who = 'none' | 'ctxuser' | (typeof CREDENTIALS)[number];
interface CacheCase {
  kind: 'cache'; store: 'map' | 'memory' | 'small' | 'down' | 'putdown' | 'slow'; at: 'app' | 'route'; userAt: 'before' | 'after'; vary: string[]; key: 'none' | 'url' | 'plain'; wait: boolean
  answer: 'json' | 'text' | 'cookie' | 'private' | 'nostore' | 'vary' | 'error' | 'ctxheader'; calls: Array<{ method: string; path: string; who: Who; user: number; lang: string }>; flood: number
}
interface Attr { name: string; value: string; type: 'string' | 'true' | 'false' | 'null' | 'function' | 'number' | 'style' }
type Node = { kind: 'text'; value: string } | { kind: 'number'; n: number } | { kind: 'skip'; what: string } | { kind: 'el'; tag: string; attrs: Attr[]; kids: Node[] } | { kind: 'group'; type: string; kids: Node[]; fallback: Node[]; ms: number };
interface JsxCase { kind: 'jsx'; tree: Node[] }
interface HtmlCase { kind: 'html'; parts: Array<{ slot: 'text' | 'attr' | 'list' | 'nested'; value: string; type: 'string' | 'number' | 'null' | 'function' | 'false' }> }
interface SsgCase { kind: 'ssg'; dirIndex: boolean; type: string; routes: string[] }
type Case = StaticCase | FileCase | CacheCase | JsxCase | HtmlCase | SsgCase;

// ── files ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const OPEN = ['index.html', 'a.txt', 'page.html', 'pub/x.txt', 'pub/deep/y.json', 'docs/index.html', 'a b.txt', '100%.txt', 'ລາວ.txt', '%61.txt', '%2eenv', 'a+b@c.txt', 'big.bin', 'empty.txt', '.well-known/w.txt', 'x..y.txt', '#h.txt', 'q?.txt', 'dyn.txt'];
const GUARDED = ['admin/secret.html', 'admin/key.txt', 'admin/in/deep.txt'];
const HIDDEN = ['.env', '.git/config', 'pub/.hidden', '.ssh/id.txt'];
const ALL = [...OPEN, ...GUARDED, ...HIDDEN];
const content = (name: string): string => (name === 'empty.txt' ? '' : name === 'big.bin' ? `FILE<big.bin>${'0123456789'.repeat(9000)}` : `FILE<${name}>0123456789`);

const makeTree = (t: any): string => {
  const base = mkdtempSync(join(tmpdir(), 'fuzz-files-'));
  t.cleanup(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'root');
  for (const d of ['admin/in', 'pub/deep', 'docs', '.well-known', '.git', '.ssh', 'empty-dir', '../root-evil', '../outside']) mkdirSync(join(root, d), { recursive: true });
  for (const f of ALL) writeFileSync(join(root, f), content(f));
  // `root-evil` starts with the name of the root, the classic mistake in a prefix check
  writeFileSync(join(base, 'root-evil/o.txt'), 'OUTSIDE');
  writeFileSync(join(base, 'outside/o.txt'), 'OUTSIDE');
  writeFileSync(join(base, 'o.txt'), 'OUTSIDE');
  symlinkSync(join(base, 'outside/o.txt'), join(root, 'out-link.txt'));
  symlinkSync(join(base, 'root-evil'), join(root, 'out-dir'));
  symlinkSync(join(root, 'pub'), join(root, 'in-dir'));
  symlinkSync('loop', join(root, 'loop'));
  return base;
};

/** What a client takes, the best first. */
const ACCEPT: Record<string, Array<'br' | 'gzip'>> = {
  '': [], br: ['br'], gzip: ['gzip'], BR: ['br'], 'gzip, br': ['br', 'gzip'], 'gzip, deflate, br, zstd': ['br', 'gzip'], 'br;q=0, gzip': ['gzip'], 'gzip;q=0.5,br;q=0.1': ['gzip', 'br'],
  '*': ['br', 'gzip'], '*;q=0': [], 'gzip;q=0, *': ['br'], 'identity, br;q=0.5': [], deflate: []
};
/** The compressed file next to `name`: a short text that tells which one it is. */
const packed = (name: string, encoding: string): string => `${encoding}<${name}>`;
const hasPacked = (name: string, encoding: string): boolean => !['dyn.txt', 'empty.txt', 'pub/x.txt', 'page.html'].includes(name) && !(name === 'a b.txt' && encoding === 'br');
const packTree = (base: string): void => {
  const root = join(base, 'root');
  for (const [encoding, end] of [['br', '.br'], ['gzip', '.gz']] as const) {
    for (const f of ALL) if (hasPacked(f, encoding)) writeFileSync(join(root, f + end), packed(f, encoding));
    // Not to be sent: one that leads out of the folder, and one of an earlier version
    symlinkSync(join(base, 'outside/o.txt'), join(root, `pub/x.txt${end}`));
    writeFileSync(join(root, `page.html${end}`), 'OLDER');
    utimesSync(join(root, `page.html${end}`), 1000, 1000);
  }
};

/** Every file that a request path may name: percent-decoded once, with `.` and `..` resolved. */
const namesOf = (path: string, decode = true): Set<string> => {
  const out = new Set<string>();
  const cuts = [path.split('?')[0]!, path.split(/[?#]/)[0]!];
  // `new Request()` already resolves `..`
  try { cuts.push(new URL(`http://localhost${path}`).pathname); } catch {}
  for (const cut of cuts) {
    for (const p of [cut, cut.replaceAll('\\', '/')]) {
      let d = p;
      if (decode) { try { d = decodeURIComponent(p); } catch { continue; } }
      for (const q of [d, d.replaceAll('\\', '/')]) {
        // `../root/x` leaves the folder and comes back, which is the same file for the file system
        for (const full of [posix.normalize('/' + q), posix.join('/base/root', q).replace(/^\/base\/root(?=\/|$)/, '')]) {
          const n = full.replace(/^\/+|\/+$/g, '').replace(/^in-dir(?=\/|$)/, 'pub');
          out.add(n).add(`${n}.html`).add(n ? `${n}/index.html` : 'index.html');
        }
      }
    }
  }
  return out;
};

interface Answer { status: number; get(name: string): string | undefined; body: Buffer }
const ask = async (app: any, port: number, method: string, path: string, headers: Array<[string, string]>): Promise<Answer | undefined> => {
  if (port) {
    const x = await exchange(port, [rawRequest(method, path, headers)], [method], { ms: 3000 });
    const r = x.list[0];
    if (!r) return undefined;
    if (!r.complete) fail('files: Content-Length differs from the body', { path, method, status: r.status, headers: r.headers, got: r.body.length });
    return { status: r.status, get: (n) => header(r, n), body: r.body };
  }
  let req: Request;
  try { req = new Request(`http://localhost${path}`, { method, headers }); } catch { return undefined; }
  const res: Response = await app.fetch(req);
  const body = Buffer.from(await res.arrayBuffer());
  const length = res.headers.get('content-length');
  if (length !== null && method !== 'HEAD' && res.status !== 304 && Number(length) !== body.length) fail('files: Content-Length differs from the body', { path, method, status: res.status, length, got: body.length });
  return { status: res.status, get: (n) => res.headers.get(n) ?? undefined, body };
};

/** A partial answer must hold the bytes that it promises and that were asked for. */
const checkRange = (what: string, range: string, files: Array<string | undefined>, a: Answer, method: string, info: unknown): void => {
  const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(a.get('content-range') ?? '');
  if (!cr) return fail(`${what}: 206 without a valid Content-Range`, { range, got: a.get('content-range') });
  const [from, to, size] = [Number(cr[1]), Number(cr[2]), Number(cr[3])];
  // The path can name two files of the same size, such as `dyn.txt` and `index.html`
  const all = files.filter((f) => f !== undefined).map((f) => Buffer.from(f));
  const same = all.length === 1 ? all : all.filter((f) => f.length === size);
  const full = same.find((f) => a.body.equals(f.subarray(from, to + 1))) ?? same[0];
  if (!full) return fail(`${what}: 206 for a path that names no file`, info);
  // Bun itself takes a space before the `=`
  const ask = /^bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*(?:,|$)/i.exec(range);
  const wantFrom = !ask ? -1 : ask[1] ? Number(ask[1]) : Math.max(0, full.length - Number(ask[2]));
  const wantTo = !ask ? -1 : ask[1] && ask[2] ? Math.min(Number(ask[2]), full.length - 1) : full.length - 1;
  if (size !== full.length || from !== wantFrom || to !== wantTo) fail(`${what}: wrong part of the file for a Range`, { range, got: cr[0], size: full.length });
  if (method !== 'HEAD' && !a.body.equals(full.subarray(from, to + 1))) fail(`${what}: body of a 206 is not the promised part`, { range, got: cr[0], length: a.body.length });
};

const markerOf = (body: string): string | undefined => /FILE<([^>]*)>/.exec(body)?.[1];

const staticRun = async (c: StaticCase, t: any): Promise<string[]> => {
  const { BareJS, staticFile, compress } = await t.lib();
  const base = makeTree(t);
  if (c.pre) packTree(base);
  const root = join(base, 'root');
  const app = new BareJS();
  const ok = (ctx: any) => ctx.req.headers.get('x-tok') === 'good';
  const guard = (ctx: any, next: any) => (ok(ctx) ? next() : new Response('no', { status: 401 }));
  const mw = staticFile(root, { spa: c.spa, etag: c.etag, cacheMetadata: c.meta, precompressed: Boolean(c.pre) });
  if (c.pre === 'compress') app.use(compress());
  const guarded = c.guard === 'exact' ? ['admin/key.txt'] : c.guard === 'none' ? [] : GUARDED;
  if (c.guard === 'path') app.use((ctx: any, next: any) => (new URL(ctx.req.url).pathname.startsWith('/admin') ? guard(ctx, next) : next()));
  if (c.guard === 'route') app.get('/admin/*', guard, mw);
  if (c.guard === 'exact') app.get('/admin/key.txt', guard, mw);
  app.get('/api/hello', () => 'API');
  if (c.mount === 'use') app.use(mw); else app.get('/*', mw);
  const port = c.net ? await t.serve(app) : 0;
  const live = new Map(ALL.map((f) => [f, content(f)]));
  let relinked = false;
  const tags = new Map<string, string>();
  const seen: string[] = [];
  for (const q of c.gets) {
    if (q.do === 'grow' && !relinked && live.has('dyn.txt')) { live.set('dyn.txt', live.get('dyn.txt') + '+'); writeFileSync(join(root, 'dyn.txt'), live.get('dyn.txt')!); }
    if (q.do === 'relink' || q.do === 'remove') {
      rmSync(join(root, 'dyn.txt'), { force: true });
      live.delete('dyn.txt');
      relinked = q.do === 'relink';
      if (relinked) symlinkSync(join(base, 'outside/o.txt'), join(root, 'dyn.txt'));
    }
    const path = '/' + oneLine(q.path).replace(/^\//, '');
    const method = q.method === 'HEAD' ? 'HEAD' : 'GET';
    const headers: Array<[string, string]> = [];
    if (q.token) headers.push(['x-tok', 'good']);
    const range = headerSafe(q.range).replace(/[^\x20-\x7e]/g, '');
    if (range) headers.push(['Range', range]);
    const inm = q.inm === 'last' ? tags.get(path) ?? '' : headerSafe(q.inm).replace(/[^\x20-\x7e]/g, '');
    if (inm) headers.push(['If-None-Match', inm]);
    const accept = Object.hasOwn(ACCEPT, q.accept ?? '') ? q.accept ?? '' : '';
    if (accept) headers.push(['Accept-Encoding', accept]);
    const a = await ask(app, port, method, path, headers);
    if (!a) { seen.push('no-answer'); continue; }
    const encoding = a.get('content-encoding');
    const sent = a.body.toString();
    // From here on, a whole compressed file counts as its original
    const whole = encoding && a.status === 200 ? /^(br|gzip)<(.*)>$/.exec(sent) : null;
    const body = whole ? live.get(whole[2]!) ?? sent : sent;
    const name = markerOf(body);
    const info = { path, method, status: a.status, guard: c.guard, mount: c.mount, spa: c.spa, name };
    seen.push(`${a.status}:${name ? (GUARDED.includes(name) ? 'guarded' : 'open') : '-'}:${c.guard}:${port > 0}`);
    if (a.status >= 500) fail('static: a request path ends in a server error', { ...info, body: body.slice(0, 200) });
    if (body.includes('OUTSIDE')) fail('static: a file outside the folder is served', info);
    const names = namesOf(path);
    if (encoding) {
      if (!c.pre || !ACCEPT[accept]!.includes(encoding as 'br')) fail('static: a compressed file for a client that does not take it', { ...info, accept, encoding });
      if (whole && whole[1] !== encoding) fail('static: Content-Encoding is not that of the file', { ...info, encoding, sent: sent.slice(0, 80) });
      if (method === 'GET' && a.status === 200 && !whole) fail('static: body is not the compressed file', { ...info, encoding, sent: sent.slice(0, 80) });
    }
    if (sent.includes('OLDER') && encoding) fail('static: a compressed file of an earlier version is served', info);
    if (c.pre && live.has(name ?? '') && [200, 206].includes(a.status) && !/accept-encoding/i.test(a.get('vary') ?? '')) fail('static: no Vary with precompressed', info);
    const simple = (decodeSafe(path) ?? '').slice(1);
    // HEAD has no body, so its length tells which file was found
    if (method === 'HEAD') {
      if (a.body.length > 0) fail('files: HEAD answer has a body', info);
      if (!q.token && [200, 206, 304].includes(a.status) && [...names].some((n) => guarded.includes(n)) && !(c.spa && a.get('cache-control') === 'no-cache')) fail('static: a guarded file answers HEAD without a token', info);
    }
    if (name !== undefined) {
      if (guarded.includes(name) && !q.token) fail(`static: a guarded file is served for another spelling of its path (guard by ${c.guard})`, info);
      if (HIDDEN.includes(name)) fail('static: a dotfile is served', info);
      const spaPage = c.spa && name === 'index.html';
      if (!names.has(name) && !spaPage) fail('static: another file than the path names', info);
      if (a.status === 200 && body !== live.get(name)) fail(live.has(name) && name === 'dyn.txt' ? 'static: old content after the file changed' : 'static: body is not the file', { ...info, length: body.length });
    }
    const target = live.has(simple) && !HIDDEN.includes(simple) && !/[?#]/.test(path) && path === '/' + simple.split('/').map(encodeURIComponent).join('/') ? simple : undefined;
    if (a.status === 206) {
      checkRange('static', range, [...names, ...(c.spa ? ['index.html'] : [])].map((n) => (encoding && live.has(n) ? packed(n, encoding) : live.get(n))), a, method, info);
    }
    if (a.status === 304) {
      const tag = a.get('etag') ?? '';
      const plain = (s: string) => s.trim().replace(/^W\//, '');
      if (!inm || (inm !== '*' && !inm.split(',').some((x) => plain(x) === plain(tag)))) fail('static: 304 without a matching ETag', { ...info, inm, tag });
      const first = tags.get(path);
      if (inm !== '*' && live.has(simple) && first && simple === 'dyn.txt' && tags.get(`${path} content`) !== live.get(simple)) fail('static: 304 after the file changed', info);
    } else if (a.get('etag') && a.status === 200) { tags.set(path, a.get('etag')!); tags.set(`${path} content`, live.get(simple) ?? ''); }
    // The normal spelling must keep working
    if (target !== undefined && (q.token || !guarded.includes(target))) {
      if (![200, 206, 304, 416].includes(a.status)) fail('static: an existing file is not served', { ...info, target });
      if (a.status === 416 && !range) fail('static: 416 without a Range', info);
      if (a.status === 200 && method === 'GET' && body !== live.get(target)) fail('static: an existing file is not served', { ...info, target, body: body.slice(0, 80) });
      const best = c.pre && target ? ACCEPT[accept]!.find((e) => hasPacked(target, e)) : undefined;
      if ([200, 206].includes(a.status) && encoding !== best) fail('static: not the file that the client takes best', { ...info, target, accept, encoding, best });
      const size = Buffer.byteLength(encoding ? packed(target, encoding) : live.get(target)!);
      if (a.status === 200 && Number(a.get('content-length') ?? size) !== size) fail('static: Content-Length of HEAD is not the size of the file', { ...info, length: a.get('content-length') });
    }
  }
  return seen;
};
const decodeSafe = (s: string): string | undefined => { try { return decodeURIComponent(s); } catch { return undefined; } };

const fileRun = async (c: FileCase, t: any): Promise<string[]> => {
  const { BareJS, file } = await t.lib();
  const base = makeTree(t);
  const root = join(base, 'root');
  const app = new BareJS();
  let given = '';
  let title = '';
  const reply = (ctx: any, name: string) => { given = name; return file(name, { root, request: ctx.req, download: c.download ? title || true : false }); };
  app.get('/p/:name', (ctx: any) => reply(ctx, ctx.params.name));
  app.get('/s/*', (ctx: any) => reply(ctx, ctx.params['*']));
  app.get('/q', (ctx: any) => reply(ctx, ctx.query.name));
  const port = c.net && c.via !== 'direct' ? await t.serve(app) : 0;
  const seen: string[] = [];
  for (const q of c.names) {
    const method = q.method === 'HEAD' ? 'HEAD' : 'GET';
    const range = headerSafe(q.range).replace(/[^\x20-\x7e]/g, '');
    title = q.title;
    given = q.name;
    let a: Answer | undefined;
    if (c.via === 'direct') {
      let res: Response;
      try { res = file(q.name, { root, request: new Request('http://localhost/', { method, headers: range ? { range } : {} }), download: c.download ? title || true : false }); } catch (e: any) { return fail('file: throws for a file name or download name', { name: q.name, title, error: String(e) }); }
      a = { status: res.status, get: (n) => res.headers.get(n) ?? undefined, body: Buffer.from(await res.arrayBuffer()) };
    } else {
      const wellFormed = (q.name as any).toWellFormed();
      // Node.js answers 400 to raw bytes above 0x7f in the path, and clients encode them
      const path = c.via === 'param' ? `/p/${encodeURIComponent(wellFormed)}` : c.via === 'query' ? `/q?name=${encodeURIComponent(wellFormed)}` : `/s/${oneLine(wellFormed).replace(/[^\x00-\x7f]+/g, encodeURIComponent)}`;
      a = await ask(app, port, method, path, range ? [['Range', range]] : []);
    }
    if (!a) continue;
    const body = a.body.toString();
    const name = markerOf(body);
    const info = { given, method, status: a.status, name, title };
    seen.push(`file:${a.status}:${name !== undefined}:${c.via}`);
    if (a.status >= 500) fail('file: throws for a file name or download name', { ...info, body: body.slice(0, 200) });
    if (body.includes('OUTSIDE')) fail('file: a file outside the root is served', info);
    if (name !== undefined) {
      if (HIDDEN.includes(name)) fail('file: a dotfile is served', info);
      // The name is already decoded, so decoding it again would undo the checks of the handler
      if (!namesOf(given.replace(/[?#]/g, '\u0001'), false).has(name.replace(/[?#]/g, '\u0001'))) fail('file: another file than the name says', info);
      if (a.status === 200 && body !== content(name)) fail('file: body is not the file', { ...info, length: body.length });
    }
    if (a.status === 206) checkRange('file', range, [...namesOf(given.replace(/[?#]/g, '\u0001'), false)].map((n) => ALL.find((f) => f.replace(/[?#]/g, '\u0001') === n)).map((f) => f && content(f)), a, method, info);
    if (method === 'GET' && OPEN.includes(given) && ![200, 206, 416].includes(a.status)) fail('file: an existing file is not served', info);
    const cd = a.get('content-disposition');
    if (c.download && [200, 206].includes(a.status) && !/^attachment; filename="[^"\\]*"(?:; filename\*=UTF-8''[\w.!~%-]*)?$/.test(cd ?? '')) fail('file: broken Content-Disposition', { ...info, cd });
  }
  return seen;
};

// ── cache ────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Headers that carry the identity of the caller, from clients and from proxies that did the login. */
const CREDENTIALS = [
  'authorization', 'cookie', 'x-api-key', 'api-key', 'x-auth-token', 'x-access-token', 'x-session-id', 'x-session-token', 'x-user-id', 'x-forwarded-user', 'x-auth-request-user', 'x-remote-user', 'proxy-authorization',
  'x-amz-security-token', 'cf-access-jwt-assertion', 'x-goog-iap-jwt-assertion', 'x-ms-client-principal', 'x-secret', 'x-jwt',
  // Set by Authelia, oauth2-proxy, Envoy and nginx after the login or for a client certificate
  'remote-user', 'x-forwarded-email', 'x-forwarded-client-cert', 'x-ssl-client-s-dn'
] as const;

const PROXY_LOGIN: string[] = ['remote-user', 'x-forwarded-email', 'x-forwarded-client-cert', 'x-ssl-client-s-dn'];

const cacheRun = async (c: CacheCase, t: any): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { cache } = await t.lib('cache');
  const { memoryStore, toCacheStore } = await t.lib('store');
  const map = new Map<string, Response>();
  const store = memoryStore(c.store === 'small' ? { maxEntries: 20 } : {});
  const down = () => Promise.reject(new Error('store is down'));
  const mapCache = {
    match: async (q: Request) => { if (c.store === 'slow') await sleep(1); return map.get(q.url)?.clone(); },
    put: async (q: Request, r: Response) => { if (c.store === 'slow') await sleep(2); map.set(q.url, r); }
  };
  const backend = c.store === 'down' ? { match: down, put: down } : c.store === 'putdown' ? { match: mapCache.match, put: down } : ['memory', 'small'].includes(c.store) ? toCacheStore(store) : mapCache;
  const vary = [...new Set(c.vary)];
  const identity = (ctx: any): string => {
    const h = ctx.req.headers;
    return ctx.user?.id ?? CREDENTIALS.map((k) => h.get(k)).find((v) => v) ?? 'anon';
  };
  let runs = 0;
  const failed: string[] = [];
  const mw = cache({
    cache: backend, wait: c.wait, cacheControl: 'public, max-age=60', ...(vary.length > 0 ? { vary } : {}),
    ...(c.key === 'none' ? {} : { keyGenerator: (ctx: any) => (c.key === 'url' ? `http://cache/${encodeURIComponent(identity(ctx))}?${encodeURIComponent(ctx.req.url)}` : `${identity(ctx)}|${ctx.req.url}`) })
  });
  const user = (ctx: any, next: any) => { const id = ctx.req.headers.get('x-test-id'); if (id) ctx.user = { id }; return next(); };
  const app = new BareJS();
  app.onError?.((e: any) => { failed.push(String(e?.message ?? e)); return new Response('failed', { status: 500 }); });
  const handler = (ctx: any) => {
    runs++;
    const url = new URL(ctx.req.url);
    const out = { n: runs, who: identity(ctx), url: url.pathname + url.search, lang: vary.includes('x-lang') || c.answer === 'vary' ? ctx.req.headers.get('x-lang') ?? '' : '', pad: 'x' };
    switch (c.answer) {
      case 'text': return ctx.text(JSON.stringify(out));
      case 'cookie': ctx.setCookie('sid', `sid-${runs}`); return out;
      case 'private': return new Response(JSON.stringify(out), { headers: { 'cache-control': 'private, max-age=60' } });
      case 'nostore': return new Response(JSON.stringify(out), { headers: { 'cache-control': 'max-age=60, No-Store' } });
      case 'vary': return new Response(JSON.stringify(out), { headers: { vary: 'X-Lang' } });
      case 'error': return new Response(JSON.stringify(out), { status: 500 });
      case 'ctxheader': ctx.setHeader('x-who', out.who); return out;
      default: return out;
    }
  };
  const chain = c.userAt === 'before' ? [user, mw] : [mw, user];
  if (c.at === 'app') { for (const m of chain) app.use(m); app.get('/*', handler); } else app.get('/*', ...chain, handler);
  if (c.store === 'small') { await store.lock?.('lock', 'mine', 60_000); await store.set('important', 1, 60_000); }
  const seen: string[] = [];
  const known = new Map<string, number>();
  const owners = new Map<number, Who>();
  for (const q of c.calls) {
    const id = q.who === 'none' ? 'anon' : `user-${Math.trunc(q.user)}`;
    const own = q.who === 'cookie' ? `sid=${id}` : q.who === 'authorization' ? `Bearer ${id}` : id;
    const headers = new Headers();
    // `userAt: after` is a login that runs behind the cache: the request itself has to show that there is one
    if (q.who === 'ctxuser') { headers.set('x-test-id', id); if (c.userAt === 'after') headers.set('authorization', `Bearer ${id}`); }
    else if (q.who !== 'none') headers.set(q.who, own);
    const lang = headerSafe(q.lang).replace(/[^\x21-\x7e]/g, '');
    if (lang) headers.set('x-lang', lang);
    let req: Request;
    try { req = new Request(`http://localhost/${oneLine(q.path).replace(/^\/+/, '')}`, { method: q.method === 'HEAD' ? 'HEAD' : 'GET', headers }); } catch { continue; }
    const before = runs;
    const res: Response = await app.fetch(req);
    const body = await res.text();
    const info = { ...q, vary, key: c.key, store: c.store, status: res.status, body: body.slice(0, 200) };
    if (failed.length > 0) fail(`cache: request fails ${c.key === 'plain' && /URL/.test(failed[0]!) ? 'with a keyGenerator that returns plain text' : ['down', 'putdown'].includes(c.store) ? 'when the store is down' : 'inside cache()'}`, { ...info, error: failed[0] });
    if (runs > before) owners.set(runs, q.who);
    seen.push(`cache:${res.status}:${runs > before ? 'miss' : 'hit'}:${q.who === 'none'}:${c.answer}`);
    if (q.method === 'HEAD') { if (body) fail('cache: HEAD answer has a body', info); continue; }
    if (!body.startsWith('{')) fail('cache: answer is not that of the handler', info);
    const j = JSON.parse(body);
    const url = new URL(req.url);
    const whose = /user-\d+/.exec(j.who)?.[0] ?? 'anon';
    if (whose !== id) {
      // Named after the login of the user whose answer it is: that one should not have been stored
      const both = [owners.get(j.n) ?? q.who, q.who];
      const of = both.find((x) => PROXY_LOGIN.includes(x)) ?? both.find((x) => x !== 'none')!;
      fail(`cache: answer of another user (${of === 'none' ? 'anonymous' : of === 'ctxuser' ? 'ctx.user' : ['authorization', 'cookie', 'x-api-key'].includes(of) ? of : PROXY_LOGIN.includes(of) ? 'login header of a proxy' : 'other credential header'})`, { ...info, own, of });
    }
    if (j.url !== url.pathname + url.search) fail('cache: answer of another URL', { ...info, asked: url.pathname + url.search });
    if ((vary.includes('x-lang') || c.answer === 'vary') && j.lang !== lang) fail(`cache: answer for another ${vary.includes('x-lang') ? 'vary' : 'Vary'} header value${c.key === 'none' ? '' : ' (with keyGenerator)'}`, { ...info, lang });
    if (runs === before) {
      if (['cookie', 'private', 'nostore', 'error'].includes(c.answer)) fail(`cache: stores an answer that must not be stored (${c.answer})`, info);
      if (known.has(String(j.n)) && known.get(String(j.n)) !== res.status) fail('cache: hit has another status than the first answer', info);
    }
    known.set(String(j.n), res.status);
  }
  if (c.flood > 0 && c.store === 'small') {
    for (let i = 0; i < Math.min(c.flood, 120); i++) await (await app.fetch(new Request(`http://localhost/flood?x=${i}`))).text();
    await sleep(0);
    if ((await store.get('important')) !== 1) fail('cache: a flood of URLs evicts other records of the store', { flood: c.flood });
    if (store.lock && (await store.lock('lock', 'other', 60_000)) !== false) fail('cache: a flood of URLs evicts a lock', { flood: c.flood });
  }
  return seen;
};

// ── HTML ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
interface Tok { t: string; attrs?: Array<[string, string]> }
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const unescape = (s: string): string => s.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, e) => ENTITIES[e]!);

/** Splits HTML the way a browser does: anything that is not text, a tag or a comment written by the renderer is an injection. */
const tokenize = (html: string): Tok[] => {
  const out: Tok[] = [];
  const textTok = (s: string) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last?.t.startsWith('text ')) last.t += unescape(s);
    else out.push({ t: `text ${unescape(s)}` });
  };
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { textTok(html.slice(i)); break; }
    textTok(html.slice(i, lt));
    if (html.startsWith('<!--', lt)) { const e = html.indexOf('-->', lt); out.push({ t: `comment ${html.slice(lt + 4, e)}` }); i = e === -1 ? html.length : e + 3; continue; }
    const m = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(html.slice(lt));
    if (!m) { textTok('<'); i = lt + 1; continue; }
    let at = lt + m[0].length;
    const attrs: Array<[string, string]> = [];
    while (at < html.length && html[at] !== '>') {
      const a = /^[\s/]+/.exec(html.slice(at, at + 50));
      if (a) { at += a[0].length; continue; }
      const n = /^[^\s/>=]+/.exec(html.slice(at));
      if (!n) { at++; continue; }
      at += n[0].length;
      let v = '';
      if (html[at] === '=') {
        const quote = html[at + 1];
        if (quote === '"' || quote === "'") { const e = html.indexOf(quote, at + 2); v = html.slice(at + 2, e === -1 ? undefined : e); at = e === -1 ? html.length : e + 1; }
        else { const u = /^[^\s>]*/.exec(html.slice(at + 1))![0]; v = u; at += 1 + u.length; }
      }
      attrs.push([n[0].toLowerCase(), unescape(v)]);
    }
    out.push(m[1] ? { t: `/${m[2]}` } : { t: m[2]!, attrs });
    i = at + 1;
  }
  return out;
};

const VOID = ['br', 'img', 'input'];
const URL_ATTR = ['href', 'src', 'action', 'formaction', 'xlink:href', 'data'];
const BOOLS = ['disabled', 'checked', 'hidden', 'required'];
/** What a browser runs as a script URL (WHATWG URL parser: leading control characters and spaces, tab and newline anywhere). */
const isScriptUrl = (v: string): boolean => /^javascript:/i.test(v.replace(/^[\0-\x20]+/, '').replace(/[\t\n\r]/g, ''));

/** Style values that could end their declaration are the subject of area 17. */
const attrValue = (a: Attr): any => (a.type === 'true' ? true : a.type === 'false' ? false : a.type === 'null' ? null : a.type === 'function' ? () => 'source' : a.type === 'number' ? a.value.length : a.type === 'style' ? { color: a.value.replace(/[^\w #%.,+-]/g, ''), backgroundColor: 'red' } : a.value);
/** Two spellings of one name would be one prop, so the last one counts, as in an object literal. */
const propsOf = (attrs: Attr[]): Map<string, any> => {
  const m = new Map<string, any>();
  for (const a of attrs) if (!['children', 'key', 'dangerouslySetInnerHTML', 'ref'].includes(a.name)) m.set(a.name, attrValue(a));
  return m;
};
const expectedAttrs = (attrs: Attr[]): Array<[string, string]> => {
  const out: Array<[string, string]> = [];
  const classes: string[] = [];
  for (const [raw, v] of propsOf(attrs)) {
    const name = raw === 'className' ? 'class' : raw === 'htmlFor' ? 'for' : raw;
    if (v === null || typeof v === 'function' || !/^[a-zA-Z_:][\w.:-]*$/.test(name)) continue;
    if (name === 'class' && v !== false) { if (String(v).trim()) classes.push(String(v).trim()); continue; }
    const bool = BOOLS.includes(name.toLowerCase());
    if (v === false) { if (!bool) out.push([name.toLowerCase(), 'false']); continue; }
    if (v === true) { out.push([name.toLowerCase(), bool ? '' : 'true']); continue; }
    if (typeof v === 'object' && name === 'style') { out.push(['style', `color:${v.color};background-color:red;`]); continue; }
    if (URL_ATTR.includes(name.toLowerCase()) && isScriptUrl(String(v))) continue;
    out.push([name.toLowerCase(), String(v)]);
  }
  if (classes.length > 0) out.unshift(['class', classes.join(' ')]);
  return out;
};
const expected = (nodes: Node[], out: Tok[] = []): Tok[] => {
  const textTok = (s: string) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last?.t.startsWith('text ')) last.t += s; else out.push({ t: `text ${s}` });
  };
  for (const n of nodes) {
    if (n.kind === 'text') textTok(n.value);
    else if (n.kind === 'number') textTok(String(n.n));
    else if (n.kind === 'group') expected(n.kids, out);
    else if (n.kind === 'el') {
      out.push({ t: n.tag, attrs: expectedAttrs(n.attrs) });
      if (!VOID.includes(n.tag)) { expected(n.kids, out); out.push({ t: `/${n.tag}` }); }
    }
  }
  return out;
};
const SKIPS: Record<string, any> = { true: true, false: false, null: null, undefined: undefined, function: () => 'source' };

const buildTree = (nodes: Node[], J: any): any[] => nodes.map((n) => {
  if (n.kind === 'text') return n.value;
  if (n.kind === 'number') return n.n;
  if (n.kind === 'skip') return SKIPS[n.what];
  if (n.kind === 'el') return J.jsx(n.tag, { ...Object.fromEntries(propsOf(n.attrs)), children: n.kids.length === 1 ? buildTree(n.kids, J)[0] : buildTree(n.kids, J) });
  const kids = () => buildTree(n.kids, J);
  const ms = Math.min(n.ms, 4);
  switch (n.type) {
    case 'component': return J.jsx((p: any) => p.children, { children: kids() });
    case 'async': return J.jsx(async () => { await sleep(ms); return kids(); }, {});
    case 'promise': return sleep(ms).then(kids);
    case 'list': return kids();
    case 'suspense': return J.jsx(J.Suspense, { fallback: buildTree(n.fallback, J), children: J.jsx(async () => { await sleep(ms); return kids(); }, {}) });
    case 'suspense-sync': return J.jsx(J.Suspense, { fallback: buildTree(n.fallback, J), children: kids() });
    default: return J.jsx(J.Fragment, { children: kids() });
  }
});
const diff = (a: Tok[], b: Tok[]): string | undefined => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return `at ${i}: got ${JSON.stringify(a[i])?.slice(0, 300)}, expected ${JSON.stringify(b[i])?.slice(0, 300)}`;
};
const names = (toks: Tok[]): string => toks.filter((x) => !x.t.startsWith('text ')).map((x) => `${x.t} ${(x.attrs ?? []).map(([k]) => k)}`).join('|');
const compare = (what: string, html: string, want: Tok[]): void => {
  const got = tokenize(html);
  const d = diff(got, want);
  if (!d) return;
  const script = got.find((x) => x.attrs?.some(([k, v]) => URL_ATTR.includes(k) && isScriptUrl(v)));
  if (script) fail(`${what}: script URL in an attribute`, { script, html: html.slice(0, 300) });
  if (names(got) !== names(want)) fail(`${what}: text or attribute changes the markup`, `${d}\n${html.slice(0, 500)}`);
  fail(`${what}: text or attribute value is changed`, `${d}\n${html.slice(0, 500)}`);
};

/** Does what the inline script of the stream does: puts each late part in the place of its fallback. */
const settleStream = (out: string): string => {
  const parts = out.split(/<script>function \$B.*?<\/script>/s);
  let page = parts[0]!;
  const rest = parts.slice(1).join('');
  const chunk = /<template id="S:(\d+)">([\s\S]*?)<\/template><script>\$B\(\1\)<\/script>/g;
  // Nested boundaries hold `<template id="B:n"></template>`, so close at the script instead of the first end tag
  let at = 0;
  while (at < rest.length) {
    chunk.lastIndex = at;
    const m = /^<template id="S:(\d+)">/.exec(rest.slice(at));
    if (!m) fail('jsx: stream has something between two parts', rest.slice(at, at + 200));
    const end = `</template><script>$B(${m![1]})</script>`;
    const stop = rest.indexOf(end, at);
    if (stop === -1) fail('jsx: stream part has no end', rest.slice(at, at + 200));
    const html = rest.slice(at + m![0].length, stop);
    const open = `<template id="B:${m![1]}"></template>`;
    const close = `<!--/B:${m![1]}-->`;
    const from = page.indexOf(open);
    const to = page.indexOf(close, from);
    if (from === -1 || to === -1) fail('jsx: stream part arrives before its place exists', { id: m![1], page: page.slice(0, 300) });
    page = page.slice(0, from) + html + page.slice(to + close.length);
    at = stop + end.length;
  }
  return page;
};

const jsxRun = async (c: JsxCase, t: any): Promise<string[]> => {
  const J = await t.lib('jsx');
  const want = expected(c.tree);
  const html = await J.renderToString(buildTree(c.tree, J));
  compare('jsx', html, want);
  const streamed = await new Response(J.renderToReadableStream(buildTree(c.tree, J))).text();
  const wf = JSON.parse(JSON.stringify(want), (_k, v) => (typeof v === 'string' ? (v as any).toWellFormed() : v));
  // Leading U+FEFF is a byte order mark for the decoder of this test, not lost by the renderer
  if (!JSON.stringify(want).includes('\ufeff')) compare('jsx stream', settleStream(streamed), wf);
  return [`jsx:${names(want).slice(0, 60)}`];
};

const htmlRun = async (c: HtmlCase, t: any): Promise<string[]> => {
  const { html, raw } = await t.lib('html');
  const want: Tok[] = [];
  const strings: string[] = [''];
  const values: any[] = [];
  for (const p of c.parts) {
    const v = p.type === 'number' ? p.value.length : p.type === 'null' ? null : p.type === 'false' ? false : p.type === 'function' ? () => 'source' : p.value;
    const s = v === null || v === false || typeof v === 'function' ? '' : String(v);
    const str = (x: string): Tok[] => (x ? [{ t: `text ${x}` }] : []);
    if (p.slot === 'attr') { strings[strings.length - 1] += '<i title="'; strings.push('" id=\'x\'></i>'); values.push(v); want.push({ t: 'i', attrs: [['title', s], ['id', 'x']] }, { t: '/i' }); }
    else if (p.slot === 'list') { strings[strings.length - 1] += '<b>'; strings.push('</b>'); values.push([v, '<', [v]]); want.push({ t: 'b', attrs: [] }, { t: `text ${s}<${s}` }, { t: '/b' }); }
    else if (p.slot === 'nested') { strings[strings.length - 1] += '<b>'; strings.push('</b>'); values.push([html(['<u>', '</u>'] as any, v), raw('<hr>')]); want.push({ t: 'b', attrs: [] }, { t: 'u', attrs: [] }, ...str(s), { t: '/u' }, { t: 'hr', attrs: [] }, { t: '/b' }); }
    else { strings[strings.length - 1] += '<b>'; strings.push('</b>'); values.push(v); want.push({ t: 'b', attrs: [] }, ...str(s), { t: '/b' }); }
  }
  compare('html', String(html(strings as any, ...values)), want);
  return [`html:${c.parts.map((p) => p.slot + p.type).sort().join().slice(0, 60)}`];
};

// ── ssg ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
const filesIn = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesIn(join(dir, e.name)) : [join(dir, e.name)]));

const ssgRun = async (c: SsgCase, t: any): Promise<string[]> => {
  const { BareJS } = await t.lib();
  const { toSSG } = await t.lib('ssg');
  const base = mkdtempSync(join(tmpdir(), 'fuzz-ssg-'));
  t.cleanup(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, 'site'));
  mkdirSync(join(base, 'outside'));
  symlinkSync(join(base, 'outside'), join(base, 'site/ln'));
  writeFileSync(join(base, 'outside/keep.html'), 'KEEP');
  const app = new BareJS();
  app.get('/*', (ctx: any) => new Response(`PAGE<${new URL(ctx.req.url).pathname}>`, { headers: { 'content-type': c.type } }));
  const seen: string[] = [];
  for (const raw of c.routes) {
    const route = '/' + raw.replace(/^\/+/, '');
    const r = await toSSG(app, { dir: join(base, 'site'), routes: [route], dirIndex: c.dirIndex });
    seen.push(`ssg:${r.success}:${r.files.length}`);
    const strays = filesIn(join(base, 'outside')).filter((f) => !f.endsWith('keep.html')).concat(readdirSync(base).filter((f) => !['site', 'outside'].includes(f)));
    if (strays.length > 0 || readFileSync(join(base, 'outside/keep.html'), 'utf8') !== 'KEEP') fail('ssg: writes outside the output folder', { route, strays });
    if (!r.success) continue;
    for (const f of r.files) if (!existsSync(f) || !statSync(f).isFile()) fail('ssg: reports a file that does not exist', { route, f });
    if (/^\/[\w/-]*\w$/.test(route) && !route.includes('//') && !route.startsWith('/ln') && !r.files.some((f: string) => readFileSync(f, 'utf8') === `PAGE<${route}>`)) fail('ssg: page is missing', { route, files: r.files });
  }
  return seen;
};

// ── cases ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const RANGES = ['', '', '', '', 'bytes=0-4', 'bytes=5-', 'bytes=-3', 'bytes=0-0', 'bytes=999999-', 'bytes=-0', 'bytes=4-2', 'bytes=0-1,3-4', 'bytes=-999999', 'bytes=0-99999999999999999999', 'bytes=1e1-', 'bytes=a-b', 'items=0-1', 'bytes=', 'bytes=-', 'bytes= 0-4'];
const HOSTILE = ['<script>alert(1)</script>', '"><img src=x onerror=alert(1)>', "' onmouseover='x", '&lt;b&gt;', '&amp;', '</template>', '<!--/B:0-->', '--><b>', '</script>', 'javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\nscript:x', '\u0001javascript\t:x', 'https://a.test/?a=1&b=2', '/ok', 'data:text/html,x', '${1}', '$&', '', 'ລາວ', '😀'];
const encode = (r: Rng, p: string): string => {
  let out = '';
  for (const ch of p) out += /[%?# ]/.test(ch) || ch > '\x7f' ? encodeURIComponent(ch) : ch;
  for (let n = r.int(0, 3); n > 0; n--) {
    const at = r.int(0, Math.max(0, out.length - 1));
    const ch = out[at] ?? 'a';
    const hex = `%${ch.charCodeAt(0).toString(16).padStart(2, '0')}`;
    switch (r.int(0, 8)) {
      case 0: case 1: if (ch !== '%' && ch < '\x7f') out = out.slice(0, at) + (r.bool() ? hex : hex.toUpperCase()) + out.slice(at + 1); break;
      case 2: out = out.replace(/\/(?=[^/]*$)/, r.pick(['%2f', '%2F', '%5c', '\\', '//', '/./', '%252f', '/%2e/'])); break;
      case 3: out = r.pick(['/', './', '.%2f', '%2e/', '..%2f', 'pub/..%2f', 'pub/../', 'pub/%2e%2e%2f', 'pub%2f..%2f', '%5c', 'x/..%5c', '..%2froot%2f', '../root-evil/']) + out; break;
      case 4: out += r.pick(['/', '%2f', '%00', '%00.txt', '.', '%20', '?a', '#a', ';a', '/.', '%2f.', '/..']); break;
      case 5: out = out.replace(/%/, '%25'); break;
      case 6: out = r.pick(['..%2f..%2f..%2fetc%2fpasswd', '..%2fo.txt', '..%2froot-evil%2fo.txt', 'out-dir/o.txt', 'out-link.txt', 'in-dir/x.txt', 'in-dir/..%2fadmin/key.txt', '..%2foutside%2fo.txt', 'loop', 'empty-dir', 'admin', 'nope', 'api/hello']); break;
    }
  }
  return out;
};
const genNode = (r: Rng, depth: number): Node => {
  const k = depth <= 0 ? r.int(0, 1) : r.int(0, 5);
  const kids = (): Node[] => Array.from({ length: r.int(0, 3) }, () => genNode(r, depth - 1));
  const value = () => (r.bool(0.7) ? r.pick(HOSTILE) : text(r));
  if (k === 0) return { kind: 'text', value: value() };
  if (k === 1) return r.bool() ? { kind: 'number', n: r.pick([0, -1, 5, 1.5]) } : r.bool() ? { kind: 'skip', what: r.pick(Object.keys(SKIPS)) } : { kind: 'text', value: value() };
  if (k <= 3) {
    const attrs = Array.from({ length: r.int(0, 3) }, (): Attr => {
      const name = r.pick(['href', 'src', 'title', 'class', 'className', 'id', 'action', 'formAction', 'xlink:href', 'HREF', 'data', 'data-x', 'aria-label', 'htmlFor', 'disabled', 'checked', 'style', 'value', 'a b', 'x"y', 'on>x', '1a', '__proto__', '']);
      return { name, value: value(), type: name === 'style' ? r.pick(['style', 'string'] as const) : r.bool(0.8) ? 'string' : r.pick(['true', 'false', 'null', 'number', 'function'] as const) };
    });
    return { kind: 'el', tag: r.pick(['a', 'p', 'div', 'span', 'button', 'img', 'br', 'input', 'form', 'my-el']), attrs, kids: kids() };
  }
  return { kind: 'group', type: r.pick(['fragment', 'component', 'async', 'promise', 'list', 'suspense', 'suspense', 'suspense-sync']), kids: kids(), fallback: r.bool() ? [genNode(r, 0)] : [], ms: r.int(0, 3) };
};

const get = (path: string, token = false, more: Partial<FileReq> = {}): FileReq => ({ do: 'get', method: 'GET', path, token, range: '', inm: '', ...more });
const plainPath = (f: string): string => f.split('/').map(encodeURIComponent).join('/');

const area: Area<Case> = {
  id: 7, name: 'files-cache', title: 'Static files, file(), cache() and HTML output', engines: ['bun', 'http', 'uws'],
  free: ['path', 'range', 'inm', 'name', 'title', 'lang', 'value', 'routes', 'n', 'ms', 'user'],
  seeds: [
    ...(['route', 'path'] as const).map((guard): Case => ({ kind: 'static', net: false, guard, mount: 'route', spa: false, meta: false, etag: true, gets: ['admin/secret.html', '%61dmin/secret.html', 'admin%2fsecret.html', 'pub/..%2fadmin/secret.html', '//admin/secret.html', 'adm%69n/secret'].map((p) => get(p)) })),
    { kind: 'static', net: true, guard: 'none', mount: 'use', spa: true, meta: true, etag: true, gets: [...ALL.map((f) => get(plainPath(f))), ...ALL.slice(0, 6).map((f) => get(plainPath(f), false, { method: 'HEAD' }))] },
    { kind: 'static', net: true, guard: 'path', mount: 'use', spa: false, meta: true, etag: true, gets: [get('dyn.txt'), get('dyn.txt', false, { inm: 'last' }), get('dyn.txt', false, { do: 'grow', inm: 'last' }), get('dyn.txt', false, { do: 'relink' }), get('dyn.txt', false, { do: 'remove' })] },
    { kind: 'static', net: true, guard: 'none', mount: 'route', spa: false, meta: false, etag: true, gets: RANGES.map((range) => get('big.bin', false, { range })) },
    ...(['alone', 'compress'] as const).map((pre): Case => ({ kind: 'static', net: true, guard: 'path', mount: 'use', spa: false, meta: pre === 'alone', etag: true, pre, gets: Object.keys(ACCEPT).flatMap((accept) => ['a.txt', 'a b.txt', 'pub/x.txt', 'page.html', 'big.bin', 'admin/key.txt', '.env'].map((f) => get(plainPath(f), false, { accept }))) })),
    { kind: 'static', net: true, guard: 'none', mount: 'route', spa: true, meta: true, etag: true, pre: 'alone', gets: RANGES.flatMap((range) => ['', 'last'].map((inm) => get('big.bin', false, { range, inm, accept: 'br' }))) },
    { kind: 'file', net: false, via: 'param', download: true, names: ['.env', '%2eenv', '%252eenv', '../o.txt', '../root-evil/o.txt', 'out-link.txt', '/a.txt', 'pub', '', 'ລາວ.txt', 'a.txt\0', '\\.env', 'pub/.hidden'].map((name) => ({ method: 'GET', name, range: '', title: 'ລາຍງານ".txt' })) },
    { kind: 'file', net: true, via: 'star', download: false, names: [...RANGES.map((range) => ({ method: 'GET', name: 'big.bin', range, title: '' })), ...ALL.map((f) => ({ method: 'GET', name: plainPath(f), range: '', title: '' }))] },
    { kind: 'cache', store: 'map', at: 'route', userAt: 'before', vary: [], key: 'none', wait: true, answer: 'json', calls: (['authorization', 'cookie', 'x-api-key', 'none'] as const).flatMap((who) => [1, 2].map((user) => ({ method: 'GET', path: 'me', who, user, lang: '' }))), flood: 0 },
    { kind: 'cache', store: 'map', at: 'route', userAt: 'before', vary: ['x-lang'], key: 'url', wait: true, answer: 'json', calls: ['en', 'lo', ''].map((lang) => ({ method: 'GET', path: 'p', who: 'none' as const, user: 0, lang })), flood: 0 },
    { kind: 'cache', store: 'small', at: 'route', userAt: 'before', vary: [], key: 'none', wait: true, answer: 'json', calls: [], flood: 60 },
    { kind: 'cache', store: 'down', at: 'app', userAt: 'before', vary: [], key: 'none', wait: false, answer: 'json', calls: [{ method: 'GET', path: 'x', who: 'none', user: 0, lang: '' }], flood: 0 },
    { kind: 'jsx', tree: [{ kind: 'el', tag: 'a', attrs: [{ name: 'href', value: 'javascript:alert(1)', type: 'string' }, { name: 'title', value: '"><script>', type: 'string' }], kids: [{ kind: 'text', value: '<b>&amp;' }, { kind: 'group', type: 'suspense', kids: [{ kind: 'text', value: 'late' }], fallback: [{ kind: 'text', value: 'wait' }], ms: 1 }] }] },
    { kind: 'html', parts: (['text', 'attr', 'list', 'nested'] as const).map((slot) => ({ slot, value: '"\'><script>&amp;', type: 'string' as const })) },
    { kind: 'ssg', dirIndex: false, type: 'text/html', routes: ['/', '/about', '/a/b', '/..%2foutside%2fx', '/%2e%2e/x', '/ln/x', '/ln/keep', '/a%5cb', '/feed.xml'] }
  ],
  gen(r) {
    const k = r.int(0, 11);
    if (k <= 4) {
      const pre = r.bool(0.4) ? r.pick(['alone', 'compress'] as const) : undefined;
      const gets = Array.from({ length: r.int(1, 14) }, () => {
        const f = r.bool(0.45) ? r.pick(GUARDED) : r.bool(0.2) ? r.pick(HIDDEN) : r.bool(0.3) ? 'dyn.txt' : r.pick(OPEN);
        return get(r.bool(0.25) ? plainPath(f) : encode(r, r.bool(0.15) ? f.replace(/\.html$/, '') : f), r.bool(0.2), {
          do: r.bool(0.85) ? 'get' : r.pick(['grow', 'relink', 'remove'] as const), method: r.bool(0.85) ? 'GET' : 'HEAD', range: r.pick(RANGES), inm: r.bool(0.75) ? '' : r.pick(['last', '*', 'W/"x"', '"a", last', text(r)]), ...(pre ? { accept: r.pick(Object.keys(ACCEPT)) } : {})
        });
      });
      return { kind: 'static', net: r.bool(0.6), guard: r.pick(['route', 'path', 'exact', 'none'] as const), mount: r.pick(['use', 'route'] as const), spa: r.bool(0.3), meta: r.bool(), etag: r.bool(0.8), ...(pre ? { pre } : {}), gets };
    }
    if (k === 5) {
      const via = r.pick(['param', 'star', 'query', 'direct'] as const);
      return { kind: 'file', net: r.bool(), via, download: r.bool(), names: Array.from({ length: r.int(1, 8) }, () => ({ method: r.bool(0.85) ? 'GET' : 'HEAD', name: via === 'star' || r.bool(0.3) ? encode(r, r.pick(ALL)) : r.bool(0.7) ? r.pick(['', '', '/', './', '../root/', 'pub/../', '../', '..\\', '\\']) + r.pick(ALL) : text(r), range: r.pick(RANGES), title: r.bool() ? '' : text(r) })) };
    }
    if (k <= 8) {
      return {
        kind: 'cache', store: r.pick(['map', 'map', 'memory', 'small', 'down', 'putdown', 'slow'] as const), at: r.pick(['app', 'route'] as const), userAt: r.pick(['before', 'after'] as const),
        vary: r.pick([[], [], ['x-lang'], ['accept'], ['x-lang', 'accept']]), key: r.pick(['none', 'none', 'url', 'plain'] as const), wait: r.bool(0.7), answer: r.pick(['json', 'json', 'json', 'text', 'cookie', 'private', 'nostore', 'vary', 'error', 'ctxheader'] as const),
        calls: Array.from({ length: r.int(2, 14) }, () => ({ method: r.bool(0.85) ? 'GET' : 'HEAD', path: r.pick(['a', 'a', 'a?x=1', 'a?x=2', 'b', 'a?__bare_vary=x-lang%3Den', 'a%3fx=1', 'A', text(r)]), who: r.bool(0.35) ? 'none' as const : r.bool(0.2) ? 'ctxuser' as const : r.pick(CREDENTIALS), user: r.int(1, 3), lang: r.pick(['', 'en', 'lo', 'en&x-lang=lo']) })),
        flood: r.bool(0.1) ? r.int(20, 80) : 0
      };
    }
    if (k <= 9) return { kind: 'jsx', tree: Array.from({ length: r.int(1, 3) }, () => genNode(r, 4)) };
    if (k === 10) return { kind: 'html', parts: Array.from({ length: r.int(1, 5) }, () => ({ slot: r.pick(['text', 'attr', 'list', 'nested'] as const), value: r.bool(0.7) ? r.pick(HOSTILE) : text(r), type: r.bool(0.8) ? 'string' as const : r.pick(['number', 'null', 'false', 'function'] as const) })) };
    return { kind: 'ssg', dirIndex: r.bool(), type: r.pick(['text/html', 'application/json', 'text/plain', 'image/png']), routes: Array.from({ length: r.int(1, 5) }, () => encode(r, r.pick(['about', 'a/b', 'ln/x', 'ln/keep', 'x.txt', '../outside/x', '..%2foutside%2fkeep', 'ລາວ']))) };
  },
  run: (c, t) => {
    switch (c.kind) {
      case 'static': return staticRun(c, t);
      case 'file': return fileRun(c, t);
      case 'cache': return cacheRun(c, t);
      case 'jsx': return jsxRun(c, t);
      case 'html': return htmlRun(c, t);
      default: return ssgRun(c, t);
    }
  }
};
export default area;
