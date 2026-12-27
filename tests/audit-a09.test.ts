import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { connect } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { BareJS } from '../src/index';
import { file } from '../src/utils/file';
import { staticFile } from '../src/utils/static';
import { cache } from '../src/utils/cache';
import { compress } from '../src/utils/compress';
import { mcp } from '../src/utils/mcp';
import { memoryStore, toCacheStore } from '../src/utils/store';
import { jsx, renderToReadableStream, renderToString, Suspense } from '../src/utils/jsx';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'bare-a09-'));
  mkdirSync(join(dir, 'admin'));
  mkdirSync(join(dir, 'pub'));
  mkdirSync(join(dir, '.well-known'));
  writeFileSync(join(dir, 'admin/secret.html'), 'SECRET');
  writeFileSync(join(dir, 'index.html'), 'INDEX');
  writeFileSync(join(dir, '.env'), 'ENV');
  writeFileSync(join(dir, '.well-known/x.txt'), 'WK');
  for (const n of ['a b.txt', 'a+b@c.txt', '100%.txt', 'ລາວ.txt', '%2eenv']) writeFileSync(join(dir, n), 'OK');
  symlinkSync(process.execPath, join(dir, 'link'));
  symlinkSync(join('admin', 'secret.html'), join(dir, 'alias.html'), 'file');
  symlinkSync('admin', join(dir, 'folder'), 'dir');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const get = (app: any, path: string, headers?: any) => app.fetch(new Request(`http://localhost${path}`, { headers }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('staticFile path spelling', () => {
  for (const spa of [false, true]) {
    test(`another spelling of a protected path is not served (spa: ${spa})`, async () => {
      const deny = (ctx: any) => ctx.status(401).json({ e: 1 });
      const byRoute = new BareJS();
      byRoute.get('/admin/*', deny);
      byRoute.get('/*', staticFile(dir, { spa }));
      const byPath = new BareJS();
      byPath.use((ctx: any, next: any) => (new URL(ctx.req.url).pathname.startsWith('/admin') ? deny(ctx) : next()));
      byPath.use(staticFile(dir, { spa }));
      for (const app of [byRoute, byPath]) {
        for (const p of [
          '/admin/secret.html', '/admin/secret', '/%61dmin/secret.html', '/%61dmin/secret', '//admin/secret.html', '///admin/secret.html',
          '/admin%2fsecret.html', '/admin%2Fsecret', '/pub/..%2fadmin/secret.html', '/pub/%2e%2e%2fadmin/secret.html',
          '/..%5cadmin%5csecret.html', '/.%2fadmin/secret.html', '/pub//..%2fadmin/secret.html', '/adm%69n/secret.html'
        ]) {
          const res = await get(app, p);
          expect([p, (await res.text()).includes('SECRET')]).toEqual([p, false]);
        }
      }
    });
  }

  test('another spelling is not served over a real connection', async () => {
    const app = new BareJS();
    app.get('/admin/*', (ctx: any) => ctx.status(401).text('login'));
    app.use(staticFile(dir));
    const raw: any = await app.listen(0, '127.0.0.1');
    const portOf = () => raw?.port || raw?.address?.()?.port || (app as any).server?.port || 0;
    for (let i = 0; i < 100 && !portOf(); i++) await sleep(10);
    const send = (path: string) => new Promise<string>((ok, fail) => {
      let out = '';
      const s = connect(portOf(), '127.0.0.1', () => s.write(`GET ${path} HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n`));
      s.on('data', (d) => { out += d; });
      s.on('error', fail);
      s.on('close', () => ok(out));
    });
    try {
      expect(await send('/.well-known/x.txt')).toContain('WK');
      const leaked: string[] = [];
      for (const p of ['/admin/secret.html', '/%61dmin/secret.html', '/admin%2fsecret.html', '/pub/..%2fadmin/secret.html']) {
        if ((await send(p)).includes('SECRET')) leaked.push(p);
      }
      expect(leaked).toEqual([]);
    } finally {
      await app.stop(true);
    }
  });

  test('a request for another route does not wait for the file system', async () => {
    const app = new BareJS();
    app.use(staticFile(dir));
    let status = 0;
    const done = get(app, '/no-such-file').then((r: Response) => { status = r.status; });
    for (let i = 0; i < 200; i++) await Promise.resolve();
    const early = status;
    await done;
    expect([early, status]).toEqual([404, 404]);
  });

  test('ordinary names, clean URLs, 403 and .well-known keep working', async () => {
    const app = new BareJS();
    app.get('/*', staticFile(dir));
    for (const [p, body] of [
      ['/', 'INDEX'], ['/admin/secret', 'SECRET'], ['/a%20b.txt', 'OK'], ['/a+b@c.txt', 'OK'], ['/a%2Bb%40c.txt', 'OK'],
      ['/100%25.txt', 'OK'], [`/${encodeURIComponent('ລາວ')}.txt`, 'OK'], ['/.well-known/x.txt', 'WK']
    ] as const) {
      expect([p, await (await get(app, p)).text()]).toEqual([p, body]);
    }
    expect((await get(app, '/..%2f..%2fetc%2fpasswd')).status).toBe(403);
    expect((await get(app, '/link')).status).toBe(403);
    expect((await get(app, '/nope')).status).toBe(404);
  });
});

// macOS and Windows find a file by more than its name
test('only the name on the disk is served, so that checks of the path hold', async () => {
  const app = new BareJS();
  app.get('/admin/*', (ctx: any) => ctx.status(401).send('no'));
  app.get('/*', staticFile(dir));
  const names = ['ADMIN/secret.html', 'Admin/secret', 'admin./secret.html', 'admin::$INDEX_ALLOCATION/secret.html', 'admin:$I30:$INDEX_ALLOCATION/secret.html',
    'INDEX.HTML', 'index.html::$DATA', 'ENV~1', 'WELL-K~1/x.txt', 'ALIAS.html', 'FOLDER/secret.html'];
  for (let i = 0; i < 2; i++) {
    for (const name of names) {
      expect([name, (await get(app, `/${name}`)).status, file(name, { root: dir }).status]).toEqual([name, 404, 404]);
    }
  }
  // The names of symlinks count as they are
  for (const name of ['alias.html', 'folder/secret.html']) {
    expect([name, await (await get(app, `/${name}`)).text(), await file(name, { root: dir }).text()]).toEqual([name, 'SECRET', 'SECRET']);
  }
  // The folder itself is given by the app
  if (process.platform !== 'linux') {
    for (const root of [dir.toLowerCase(), dir.toUpperCase()]) {
      expect([root, await file('admin/secret.html', { root }).text()]).toEqual([root, 'SECRET']);
      expect(await (await get(new BareJS().get('/*', staticFile(root)), '/admin/secret.html')).text()).toBe('SECRET');
    }
  }
});

test('file({ root }) does not decode the name again and hides dotfiles', async () => {
  const app = new BareJS();
  app.get('/dl/:name', (ctx: any) => (ctx.params.name.startsWith('.') ? ctx.status(401).send('no') : file(ctx.params.name, { root: dir })));
  expect((await get(app, '/dl/%252eenv')).status).toBe(200); // the file that is really called "%2eenv"
  expect(await (await get(app, '/dl/%252eenv')).text()).toBe('OK');
  expect(await (await get(app, '/dl/100%25.txt')).text()).toBe('OK');
  expect(file('.env', { root: dir }).status).toBe(404);
  expect(file('pub/../.env', { root: dir }).status).toBe(404);
  expect(file('.well-known/x.txt', { root: dir }).status).toBe(200);
  expect(file('../x', { root: join(dir, 'pub') }).status).toBe(403);
});

describe('cache()', () => {
  const build = (opt: any, handler: any, pre: any[] = [], post: any[] = []) =>
    new BareJS().get('/x', ...(pre as []), cache({ cache: toCacheStore(memoryStore()), wait: true, ...opt }), ...(post as []), handler);
  const me = (ctx: any) => ({ me: ctx.req.headers.get('x-api-key') });
  const needKey = (ctx: any, next: any) => (ctx.req.headers.get('x-api-key') ? next() : ctx.status(401).json({ e: 1 }));

  test('responses for a custom credential header are not shared', async () => {
    const before = build({}, me, [needKey]);
    expect(await (await get(before, '/x', { 'x-api-key': 'a' })).json()).toEqual({ me: 'a' });
    expect(await (await get(before, '/x', { 'x-api-key': 'b' })).json()).toEqual({ me: 'b' });
    const after = build({}, me, [], [needKey]);
    await get(after, '/x', { 'x-api-key': 'a' });
    expect((await get(after, '/x')).status).toBe(401);
  });

  test('responses for a request with ctx.user are not shared', async () => {
    const login = (ctx: any, next: any) => { ctx.user = { id: ctx.req.headers.get('x-who') }; return next(); };
    for (const app of [build({}, (ctx: any) => ({ id: ctx.user.id }), [login]), build({}, (ctx: any) => ({ id: ctx.user.id }), [], [login])]) {
      await get(app, '/x', { 'x-who': '1' });
      expect(await (await get(app, '/x', { 'x-who': '2' })).json()).toEqual({ id: '2' });
    }
  });

  test('normal browser requests are cached, also with the credential header in vary', async () => {
    let n = 0;
    const plain = build({}, () => ({ n: ++n }));
    const browser = { 'sec-fetch-user': '?1', 'sec-fetch-mode': 'navigate', 'user-agent': 'x', 'x-request-id': '1', 'upgrade-insecure-requests': '1' };
    await get(plain, '/x', browser);
    expect(await (await get(plain, '/x', browser)).json()).toEqual({ n: 1 });
    const varied = build({ vary: 'X-Api-Key' }, () => ({ n: ++n }));
    await get(varied, '/x', { 'x-api-key': 'a' });
    expect(await (await get(varied, '/x', { 'x-api-key': 'a' })).json()).toEqual({ n: 2 });
    expect(await (await get(varied, '/x', { 'x-api-key': 'b' })).json()).toEqual({ n: 3 });
  });

  test('vary is part of the key with keyGenerator too', async () => {
    const app = build({ keyGenerator: (c: any) => c.req.url, vary: 'accept-language' }, (ctx: any) => ({ l: ctx.req.headers.get('accept-language') }));
    await get(app, '/x', { 'accept-language': 'en' });
    expect(await (await get(app, '/x', { 'accept-language': 'lo' })).json()).toEqual({ l: 'lo' });
  });

  test('a store that is down is a miss', async () => {
    const down = { match: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); } };
    expect((await get(build({ cache: down }, () => ({ ok: 1 })), '/x')).status).toBe(200);
  });

  test('cached pages neither evict locks nor grow without limit in memoryStore', async () => {
    const store = memoryStore({ maxEntries: 50 });
    await store.lock!('lock', 't', 60_000);
    await store.set('idem', 1, 60_000);
    const c = toCacheStore(store);
    for (let i = 0; i < 200; i++) await c.put(`http://h/?${i}`, new Response('x'));
    expect(await store.get('idem')).toBe(1);
    expect(await store.lock!('lock', 'other', 60_000)).toBe(false);
    // The lock has a place of its own
    expect((await store.keys!()).length).toBeLessThanOrEqual(51);

    const big = memoryStore();
    for (let i = 0; i < 100; i++) await big.set(`cache:${i % 90}`, { bodyB64: 'x'.repeat(1024 * 1024) }, 60_000);
    expect((await big.keys!('cache:')).length).toBe(64);
    for (const k of await big.keys!()) await big.del(k);
    for (let i = 0; i < 64; i++) await big.set(`cache:${i}`, { bodyB64: 'x'.repeat(1024 * 1024) }, 60_000);
    expect((await big.keys!()).length).toBe(64);
  });
});

const compressed = (length: number) => {
  let body = '';
  for (let i = 0; body.length < length; i++) body += Math.imul(i, 2654435761).toString(36) + ' ';
  return { body, app: new BareJS().get('/x', compress(), () => new Response(body, { headers: { 'content-type': 'text/plain' } })) };
};

test('compress() keeps the event loop free for large bodies', async () => {
  const { body, app } = compressed(3_000_000);
  // Turns of the event loop: thousands when it is free, almost none when it is blocked, also on a slow machine.
  // Bun 1.5.0 itself sometimes pauses the loop for 50 ms, so one free run out of five is enough; blocking code blocks every run.
  let most = 0;
  let res!: Response;
  for (let i = 0; i < 5 && most <= 200; i++) {
    let turns = 0;
    let running = true;
    const turn = () => { turns++; if (running) setImmediate(turn); };
    setImmediate(turn);
    res = await get(app, '/x', { 'accept-encoding': 'br' });
    running = false;
    most = Math.max(most, turns);
  }
  // The callback functions of `node:zlib` in Deno run on the main thread
  if (!('Deno' in globalThis)) expect(most).toBeGreaterThan(200);
  expect(res.headers.get('content-encoding')).toBe('br');
  expect(brotliDecompressSync(new Uint8Array(await res.arrayBuffer())).toString()).toBe(body);
});

test('compress() bounds its queue of large bodies', async () => {
  const { body, app } = compressed(600_000);
  const seen = await Promise.all(Array.from({ length: 24 }, async () => {
    const r = await get(app, '/x', { 'accept-encoding': 'gzip' });
    const enc = r.headers.get('content-encoding');
    const bytes = new Uint8Array(await r.arrayBuffer());
    expect((enc ? gunzipSync(bytes) : Buffer.from(bytes)).toString() === body).toBe(true);
    return enc;
  }));
  expect(seen).toContain(null);
  expect(seen.filter((e) => e === 'gzip').length).toBe(18);
  expect((await get(app, '/x', { 'accept-encoding': 'gzip' })).headers.get('content-encoding')).toBe('gzip');
});

describe('jsx', () => {
  test('script URLs are left out of URL attributes', async () => {
    for (const url of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\nscript:alert(1)', '\u0001javascript\t:alert(1)']) {
      expect(await renderToString(jsx('a', { href: url, children: 'x' }))).toBe('<a>x</a>');
      expect(await renderToString(jsx('button', { formAction: url }))).toBe('<button></button>');
    }
    for (const url of ['/javascript:x', 'https://x/?q=javascript:1', '#javascript:', 'javascripts:x']) {
      expect(await renderToString(jsx('a', { href: url }))).toBe(`<a href="${url}"></a>`);
    }
  });

  test('sync and async children keep their order', async () => {
    const A = async ({ t }: any) => { await sleep(2); return t; };
    const tree = jsx('p', { children: ['1', jsx(A, { t: '2' }), '3', [jsx(A, { t: '<' }), 5], Promise.resolve('6' as any)] });
    expect(await renderToString(tree)).toBe('<p>123&lt;56</p>');
    const Boom = () => { throw new Error('boom'); };
    await expect(renderToString(jsx(Boom, {}))).rejects.toThrow('boom');
  });

  test('a nested Suspense does not wait for a slower sibling', async () => {
    const D = async ({ ms, t }: any) => { await sleep(ms); return t; };
    const N = async () => { await sleep(5); return jsx(Suspense, { children: jsx(D, { ms: 5, t: 'FAST' }) }); };
    const out = await new Response(renderToReadableStream([
      jsx(Suspense, { children: jsx(D, { ms: 200, t: 'SLOW' }) }), jsx(Suspense, { children: jsx(N, {}) })
    ])).text();
    expect(out.indexOf('FAST')).toBeGreaterThan(-1);
    expect(out.indexOf('FAST')).toBeLessThan(out.indexOf('SLOW'));
  });
});

test('an MCP tool call does not go through the whole route table again', async () => {
  const app = new BareJS();
  for (let i = 0; i < 400; i++) app.get(`/r${i}`, () => `r${i}`);
  app.use(mcp());
  const call = async () => (await app.fetch(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_r5', arguments: {} } })
  }))).json();
  await call();
  let reads = 0;
  for (const route of app.routes as any[]) {
    const { path } = route;
    Object.defineProperty(route, 'path', { get: () => { reads++; return path; } });
  }
  expect((await call()).result.content).toEqual([{ type: 'text', text: 'r5' }]);
  expect(reads).toBeLessThan(10);
});
