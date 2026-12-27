import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { BareJS, compress, staticFile } from '../src';
import { createNegotiator } from '../src/utils/accept-encoding';
import { cache } from '../src/utils/cache';
import { tryLoadUws } from '../src/runtime/uws';
import { ON_NODE } from '../src/core/lazy-request';

let dir: string;
let root: string;
const TIME = 1_700_000_000;
const text = (name: string, length = 5000): string => `${name} `.repeat(Math.ceil(length / (name.length + 1)));
/** Not compressible, so that its `.br` is large too. */
const noise = Array.from({ length: 60_000 }, (_, i) => ((i * 7919 + 13) ** 2 % 1_000_003).toString(36)).join('');

const put = (name: string, data: string | Uint8Array, time = TIME): void => {
  writeFileSync(join(root, name), data);
  utimesSync(join(root, name), time, time);
};
const putAll = (name: string, content = text(name)): void => {
  put(name, content);
  put(`${name}.br`, brotliCompressSync(content));
  put(`${name}.gz`, gzipSync(content));
};

const get = async (mw: any, path: string, headers: Record<string, string> = {}, method = 'GET', isFallback = false) => {
  const res: Response = await mw(
    { req: new Request(`http://localhost${path}`, { method, headers }), _isStaticFallback: isFallback, status: (status: number) => ({ send: (b: string) => new Response(b, { status }) }) },
    () => new Response('missing', { status: 404 })
  );
  const bytes = Buffer.from(await res.arrayBuffer());
  const encoding = res.headers.get('content-encoding');
  const plain = method === 'HEAD' || res.status !== 200 ? '' : (encoding === 'br' ? brotliDecompressSync(bytes) : encoding === 'gzip' ? gunzipSync(bytes) : bytes).toString();
  return { status: res.status, encoding, vary: res.headers.get('vary'), type: res.headers.get('content-type'), etag: res.headers.get('etag'), length: res.headers.get('content-length'), headers: res.headers, bytes, plain };
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'bare-pre-')));
  root = join(dir, 'root');
  mkdirSync(join(root, 'sub'), { recursive: true });
  mkdirSync(join(dir, 'outside'));
  putAll('app.js');
  putAll('page.html');
  putAll('sub/index.html');
  putAll('large.txt', noise);
  put('gz-only.css', text('gz'));
  put('gz-only.css.gz', gzipSync(text('gz')));
  put('plain.txt', text('plain'));
  putAll('old.js');
  for (const ext of ['br', 'gz']) utimesSync(join(root, `old.js.${ext}`), TIME - 60, TIME - 60);
  putAll('fraction.js');
  utimesSync(join(root, 'fraction.js'), TIME + 0.9, TIME + 0.9);
  put('tiny.txt', 'a');
  put('tiny.txt.br', brotliCompressSync('a'));
  put('broken.js', text('broken'));
  put('broken.js.br', '');
  put('folder.js', text('folder'));
  mkdirSync(join(root, 'folder.js.br'));
  put('orphan.js.br', brotliCompressSync(text('orphan')));
  mkdirSync(join(root, '.well-known'));
  putAll('.well-known/a.js');
  for (const name of ['js', 'a.b.js', 'UP.JS', 'x.', 'none']) put(name, text(name));
  put('.secret.js', text('secret'));
  put('.secret.js.br', brotliCompressSync(text('secret')));
  writeFileSync(join(dir, 'outside', 'x.br'), brotliCompressSync(text('OUTSIDE', 100)));
  if (process.platform !== 'win32') {
    put('escape.js', text('escape'));
    symlinkSync('../outside/x.br', join(root, 'escape.js.br'));
    symlinkSync('app.js.br', join(root, 'linked.js.br'));
    put('linked.js', text('app.js'));
    symlinkSync('app.js', join(root, 'alias.txt'));
    // The original leaves the folder, the compressed file does not, and the other way round
    writeFileSync(join(dir, 'outside', 'secret.js'), text('OUTSIDE'));
    writeFileSync(join(dir, 'outside', 'secret.js.br'), brotliCompressSync(text('OUTSIDE')));
    symlinkSync('../outside/secret.js', join(root, 'leaves.js'));
    put('leaves.js.br', brotliCompressSync(text('leaves')), Math.ceil(Date.now() / 1000) + 60);
    symlinkSync('../outside', join(root, 'folder-out'));
    symlinkSync('sub', join(root, 'folder-in'));
    symlinkSync('app.js', join(root, 'other.css'));
    put('other.css.br', brotliCompressSync(text('app.js')));
    symlinkSync('nowhere', join(root, 'dangling.js'));
    put('dangling.js.br', brotliCompressSync('x'));
    put('pipe.js', text('pipe'));
    execFileSync('mkfifo', [join(root, 'pipe.js.br')]);
  }
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// Not made on Windows, see above
const LINKS: Array<[string, string]> = process.platform === 'win32' ? [] : [['/alias.txt', text('app.js')]];

for (const cacheMetadata of [false, true]) {
  describe(`staticFile({ precompressed: true }), cacheMetadata: ${cacheMetadata}`, () => {
    // Twice, because the first request for a folder takes another way than the next ones
    const twice = async (check: (mw: any) => Promise<void>, options = {}) => {
      const mw = staticFile(root, { precompressed: true, cacheMetadata, ...options });
      for (let i = 0; i < 2; i++) await check(mw);
    };

    test('sends the file that the client accepts, with the type of the original', () => twice(async (mw) => {
      for (const [accept, encoding] of [
        ['gzip, deflate, br, zstd', 'br'], ['gzip', 'gzip'], ['br;q=0.5, gzip', 'gzip'], ['br;q=0, gzip;q=0.1', 'gzip'], ['*', 'br'], ['*;q=0.1, br;q=0', 'gzip'], ['BR', 'br'],
        ['identity', null], ['identity, br;q=0.5', null], ['identity;q=0.5, br', 'br'], ['identity;q=0', null], ['deflate', null], ['br;q=0', null], ['', null]
      ] as const) {
        const reply = await get(mw, '/app.js', { 'accept-encoding': accept });
        expect({ accept, encoding: reply.encoding, status: reply.status, vary: reply.vary, plain: reply.plain }).toEqual({ accept, encoding, status: 200, vary: 'Accept-Encoding', plain: text('app.js') });
        expect(reply.type).toContain('javascript');
        expect(reply.length).toBe(String(reply.bytes.length));
      }
    }));

    test('finds it for clean urls, folders and large files too', () => twice(async (mw) => {
      for (const [path, plain] of [['/page', text('page.html')], ['/sub', text('sub/index.html')], ['/sub/', text('sub/index.html')], ['/large.txt', noise], ...LINKS] as const) {
        const reply = await get(mw, path, { 'accept-encoding': 'br' });
        // `alias.txt` has no `alias.txt.br` next to it
        expect({ path, encoding: reply.encoding, same: reply.plain === plain }).toEqual({ path, encoding: path === '/alias.txt' ? null : 'br', same: true });
      }
      expect((await get(mw, '/gz-only.css', { 'accept-encoding': 'br, gzip' })).encoding).toBe('gzip');
    }));

    test('sends the original when the compressed file is no good', () => twice(async (mw) => {
      for (const name of ['plain.txt', 'old.js', 'tiny.txt', 'broken.js', 'folder.js', ...(process.platform === 'win32' ? [] : ['escape.js'])]) {
        const reply = await get(mw, `/${name}`, { 'accept-encoding': 'br' });
        expect({ name, status: reply.status, encoding: reply.encoding, vary: reply.vary }).toEqual({ name, status: 200, encoding: null, vary: 'Accept-Encoding' });
        expect(reply.plain).toBe(name === 'tiny.txt' ? 'a' : text(name === 'plain.txt' ? 'plain' : name === 'old.js' ? name : name.slice(0, -3)));
      }
      // `brotli` leaves out the part of the time below a second
      expect((await get(mw, '/fraction.js', { 'accept-encoding': 'br' })).encoding).toBe('br');
      if (process.platform !== 'win32') expect((await get(mw, '/linked.js', { 'accept-encoding': 'br' })).encoding).toBe('br');
    }));

    test('needs the original, and leaves a request for the compressed file alone', () => twice(async (mw) => {
      expect((await get(mw, '/orphan.js', { 'accept-encoding': 'br' })).status).toBe(404);
      expect((await get(mw, '/.secret.js', { 'accept-encoding': 'br' })).status).toBe(404);
      const direct = await get(mw, '/app.js.br', { 'accept-encoding': 'br' });
      const off = await get(staticFile(root, { cacheMetadata }), '/app.js.br', { 'accept-encoding': 'br' });
      expect([direct.status, direct.encoding, direct.type, direct.etag, direct.bytes.equals(off.bytes)]).toEqual([200, null, off.type, off.etag, true]);
    }));

    test.skipIf(process.platform === 'win32')('treats a symlink as it does without the option', () => twice(async (mw) => {
      const plainMw = staticFile(root, { cacheMetadata });
      for (const [path, status, encoding] of [
        ['/leaves.js', 403, null], ['/folder-out/secret.js', 403, null], ['/dangling.js', 404, null], ['/folder-in/index.html', 200, 'br'], ['/other.css', 200, 'br'], ['/pipe.js', 200, null]
      ] as const) {
        for (const method of ['GET', 'HEAD']) {
          const reply = await get(mw, path, { 'accept-encoding': 'br' }, method);
          const plain = await get(plainMw, path, {}, method);
          expect({ path, status: reply.status, encoding: reply.encoding, type: reply.type }).toEqual({ path, status, encoding, type: plain.type });
          expect([plain.status, reply.plain]).toEqual([status, plain.plain]);
          expect(reply.bytes.toString('latin1')).not.toContain('OUTSIDE');
        }
      }
    }));

    test('gives each name its own type, whatever was asked for before', () => twice(async (mw) => {
      const js = (await get(mw, '/app.js')).type;
      const none = (await get(mw, '/none')).type;
      expect(js).toContain('javascript');
      for (const name of ['js', 'x.']) expect({ name, type: (await get(mw, `/${name}`)).type }).toEqual({ name, type: none });
      for (const name of ['a.b.js', 'UP.JS']) expect({ name, type: (await get(mw, `/${name}`)).type }).toEqual({ name, type: js });
    }));

    test('hides dotfiles at every depth, but not /.well-known', () => twice(async (mw) => {
      for (const path of ['/.secret.js', '/sub/../.secret.js', '/%2esecret.js', '/sub/.x', '/.well-known/.x', '/..secret', '/.', '//.secret.js']) {
        expect({ path, status: (await get(mw, path, { 'accept-encoding': 'br' })).status }).toEqual({ path, status: 404 });
      }
      expect((await get(mw, '/.well-known/a.js', { 'accept-encoding': 'br' })).encoding).toBe('br');
    }));

    test('has an ETag for each form', () => twice(async (mw) => {
      const tags = new Map<string, string>();
      for (const accept of ['identity', 'br', 'gzip']) tags.set(accept, (await get(mw, '/app.js', { 'accept-encoding': accept })).etag!);
      expect(new Set(tags.values()).size).toBe(3);
      for (const [accept] of tags) {
        for (const [of, tag] of tags) {
          const reply = await get(mw, '/app.js', { 'accept-encoding': accept, 'if-none-match': tag });
          expect({ accept, of, status: reply.status }).toEqual({ accept, of, status: accept === of ? 304 : 200 });
          expect([reply.vary, reply.etag]).toEqual(['Accept-Encoding', tags.get(accept)!]);
          if (reply.status === 304) expect(reply.encoding).toBe(null);
        }
      }
    }));

    test('gives a range of the form that it names', () => twice(async (mw) => {
      const whole = await get(mw, '/app.js', { 'accept-encoding': 'br' });
      const size = whole.bytes.length;
      const part = await get(mw, '/app.js', { 'accept-encoding': 'br', range: 'bytes=2-9' });
      expect([part.status, part.encoding, part.headers.get('content-range'), part.bytes.equals(whole.bytes.subarray(2, 10))]).toEqual([206, 'br', `bytes 2-9/${size}`, true]);
      const beyond = await get(mw, '/app.js', { 'accept-encoding': 'br', range: `bytes=${size}-` });
      expect([beyond.status, beyond.encoding, beyond.headers.get('content-range')]).toEqual([416, null, `bytes */${size}`]);
    }));

    test('answers HEAD as it answers GET', () => twice(async (mw) => {
      for (const path of ['/app.js', '/large.txt', '/plain.txt']) {
        const [head, full] = [await get(mw, path, { 'accept-encoding': 'br' }, 'HEAD'), await get(mw, path, { 'accept-encoding': 'br' })];
        expect([...head.headers]).toEqual([...full.headers]);
        expect(head.bytes.length).toBe(0);
      }
    }));

    test('is off by default', () => twice(async (mw) => {
      const reply = await get(mw, '/app.js', { 'accept-encoding': 'br' });
      expect([reply.encoding, reply.vary, reply.plain]).toEqual([null, null, text('app.js')]);
    }, { precompressed: undefined }));

    test('sends the fallback page of a single page app compressed', () => twice(async (mw) => {
      for (const [accept, encoding] of [['br', 'br'], ['gzip', 'gzip'], ['identity', null]] as const) {
        const reply = await get(mw, '/some/route', { 'accept-encoding': accept }, 'GET', true);
        expect([reply.status, reply.encoding, reply.vary, reply.plain === text('page.html'), reply.headers.get('cache-control')]).toEqual([200, encoding, 'Accept-Encoding', true, 'no-cache']);
        expect(reply.type).toContain('text/html');
        const head = await get(mw, '/some/route', { 'accept-encoding': accept }, 'HEAD', true);
        expect([head.status, head.encoding, head.bytes.length]).toEqual([200, encoding, 0]);
      }
    }, { spa: true, spaFallback: 'page.html' }));

    test('sees a compressed file that comes, changes or goes', async () => {
      const mw = staticFile(root, { precompressed: true, cacheMetadata });
      const encodingOf = async () => (await get(mw, '/live.js', { 'accept-encoding': 'br' })).encoding;
      put('live.js', text('one'));
      expect([await encodingOf(), await encodingOf()]).toEqual([null, null]);
      put('live.js.br', brotliCompressSync(text('one')));
      expect(await encodingOf()).toBe('br');
      put('live.js', text('two'), TIME + 5);
      const changed = await get(mw, '/live.js', { 'accept-encoding': 'br' });
      expect([changed.encoding, changed.plain === text('two')]).toEqual([null, true]);
      put('live.js.br', brotliCompressSync(text('two')), TIME + 5);
      expect(await encodingOf()).toBe('br');
      unlinkSync(join(root, 'live.js.br'));
      expect(await encodingOf()).toBe(null);
    });
  });
}

test.skipIf(process.platform !== 'linux')('no descriptor stays open', async () => {
  const mw = staticFile(root, { precompressed: true, spa: true, spaFallback: 'page.html' });
  const open = () => readdirSync('/proc/self/fd').filter((fd) => {
    try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(root); } catch { return false; }
  }).length;
  const etag = (await get(mw, '/app.js', { 'accept-encoding': 'br' })).etag!;
  for (let i = 0; i < 30; i++) {
    for (const path of ['/app.js', '/large.txt', '/old.js', '/escape.js', '/broken.js', '/folder.js', '/tiny.txt']) {
      for (const method of ['GET', 'HEAD']) await get(mw, path, { 'accept-encoding': 'br, gzip' }, method);
    }
    expect((await get(mw, '/app.js', { 'accept-encoding': 'br', 'if-none-match': etag })).status).toBe(304);
    await get(mw, '/app.js', { 'accept-encoding': 'br', range: 'bytes=99999-' });
    for (const method of ['GET', 'HEAD']) await get(mw, '/route', { 'accept-encoding': 'br' }, method, true);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(open()).toBe(0);
});

test('compress() and cache() leave the right form to each client', async () => {
  const store = new Map<string, Response>();
  const customCache = { match: async (req: Request) => store.get(req.url)?.clone(), put: async (req: Request, res: Response) => { store.set(req.url, res); }, delete: async () => true };
  const app = new BareJS();
  app.use(compress());
  app.get('/plain.txt', staticFile(root, { precompressed: true }));
  app.get('/app.js', cache({ cache: customCache, vary: 'accept-encoding', wait: true } as any), staticFile(root, { precompressed: true }));
  app.get('/page.html', cache({ cache: customCache, wait: true } as any), staticFile(root, { precompressed: true }));
  const ask = async (path: string, accept: string) => {
    const res = await app.fetch(new Request(`http://localhost${path}`, { headers: { 'accept-encoding': accept } }));
    const bytes = Buffer.from(await res.arrayBuffer());
    const encoding = res.headers.get('content-encoding');
    return [encoding, res.headers.get('vary'), (encoding === 'br' ? brotliDecompressSync(bytes) : encoding === 'gzip' ? gunzipSync(bytes) : bytes).toString().slice(0, 6)];
  };
  for (let i = 0; i < 2; i++) {
    for (const [path, start] of [['/app.js', 'app.js'], ['/page.html', 'page.h'], ['/plain.txt', 'plain ']] as const) {
      for (const [accept, encoding] of [['br', 'br'], ['identity', null], ['gzip', 'gzip']] as const) {
        const [got, vary, plain] = await ask(path, accept);
        expect([path, got, plain]).toEqual([path, encoding, start]);
        expect(String(vary).toLowerCase()).toContain('accept-encoding');
      }
    }
  }
});

test('the negotiator orders by q, then by the order of the server', () => {
  const accepted = createNegotiator(['br', 'gzip']);
  for (const [accept, expected] of [
    ['gzip, br', ['br', 'gzip']], ['gzip;q=1.0, br;q=0.9', ['gzip', 'br']], ['br, identity', ['br', 'identity']], ['identity;q=0, *', ['br', 'gzip']],
    ['*;q=0', []], ['br;q=x', ['br']], [',;q=1, br ; Q=0.2 ,', ['br']], ['brotli', []]
  ] as const) expect({ accept, got: [...accepted(accept)] as string[] }).toEqual({ accept, got: [...expected] });
});

const asNode = <T>(run: () => T): T => {
  const bun = (globalThis as any).Bun;
  if (ON_NODE) delete (globalThis as any).Bun;
  try { return run(); } finally { if (ON_NODE && bun) (globalThis as any).Bun = bun; }
};
const engines = ON_NODE ? ['http', ...(asNode(tryLoadUws) !== null ? ['uws'] : [])] : [undefined];
for (const engine of engines) {
  test(`goes over a real connection, engine ${engine ?? 'default'}`, async () => {
    const app = new BareJS();
    app.get('/*', staticFile(root, { precompressed: true }));
    const server: any = await asNode(() => app.listen(0, '127.0.0.1', false, engine ? { engine } as any : undefined));
    try {
      for (const [path, content] of [['/app.js', text('app.js')], ['/large.txt', noise]] as const) {
        for (const [accept, encoding] of [['br', 'br'], ['gzip', 'gzip'], ['identity', undefined]] as const) {
          const [headers, bytes] = await new Promise<[http.IncomingHttpHeaders, Buffer]>((resolve, reject) => {
            http.get({ port: server.port, host: '127.0.0.1', path, headers: { 'accept-encoding': accept } }, (res) => {
              const parts: Buffer[] = [];
              res.on('data', (part) => parts.push(part)).on('end', () => resolve([res.headers, Buffer.concat(parts)])).on('error', reject);
            }).on('error', reject);
          });
          expect({ path, accept, encoding: headers['content-encoding'], vary: headers.vary }).toEqual({ path, accept, encoding, vary: 'Accept-Encoding' });
          expect((encoding === 'br' ? brotliDecompressSync(bytes) : encoding ? gunzipSync(bytes) : bytes).toString() === content).toBe(true);
        }
      }
    } finally {
      await server.stop(true);
    }
  });
}
