import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { file, staticFile } from '../src';
import { runtime, setRuntime } from '../src/runtime';
import { openInside, openPlain } from '../src/utils/open-inside';

const isBun = runtime.name === 'bun';
let dir: string;
let root: string;
const original = runtime;

/** Runs when `staticFile()` reads the `Range` header, which is after its checks and before it reads the file. */
let onRange: (() => void) | undefined;

const get = (mw: any, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> => {
  const req = new Request(`http://localhost${path}`, { method, headers });
  const sent = new Headers(headers);
  Object.defineProperty(req, 'headers', { value: { get: (name: string) => { if (name === 'range') onRange?.(); return sent.get(name); } } });
  return mw(
    { req, status: (status: number) => ({ send: (b: string) => new Response(b, { status }) }) },
    () => new Response('missing', { status: 404 })
  );
};

beforeAll(() => {
  dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'bare-swap-')));
  root = join(dir, 'root');
  mkdirSync(join(root, 'sub'), { recursive: true });
  mkdirSync(join(dir, 'outside'));
});
beforeEach(() => {
  for (const [name, size] of [['small.txt', 1000], ['large.txt', 200_000]] as const) {
    rmSync(join(root, name), { force: true });
    writeFileSync(join(root, name), 'p'.repeat(size));
    writeFileSync(join(dir, 'outside', name), 'S'.repeat(size));
  }
});
afterEach(() => { setRuntime(original); onRange = undefined; });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Swaps the file for a symlink after `staticFile()` and `file()` have checked its path */
const swapAfterCheck = (name: string): void => {
  onRange = () => {
    rmSync(join(root, name), { force: true });
    symlinkSync(join('..', 'outside', name), join(root, name));
  };
  const swap = onRange;
  setRuntime({
    ...original,
    openFile(path: string) {
      swap();
      return original.openFile(path);
    }
  });
};

/** A small file was already read. A large one is opened again to send it, and the reply is cut when it is not the same file. */
const expectChecked = async (res: Response, name: string): Promise<void> => {
  expect(readlinkSync(join(root, name))).toContain('outside');
  if (name === 'small.txt') expect(await res.text()).toBe('p'.repeat(1000));
  else expect(await res.text().catch((err) => err.message)).toBe('[BareJS] The file changed before it was sent');
};

describe('a file that becomes a symlink between the check and the reading', () => {
  for (const name of isBun ? ['small.txt'] : ['small.txt', 'large.txt']) {
    for (const cacheMetadata of [false, true]) {
      test(`staticFile() sends the checked file (${name}, cacheMetadata: ${cacheMetadata})`, async () => {
        const mw = staticFile(root, { cacheMetadata });
        await (await get(mw, `/${name}`)).text();
        swapAfterCheck(name);
        const res = await get(mw, `/${name}`);
        expect(res.status).toBe(200);
        await expectChecked(res, name);
      });
    }
    test(`staticFile() sends a range of the checked file (${name})`, async () => {
      swapAfterCheck(name);
      const res = await get(staticFile(root), `/${name}`, { range: 'bytes=10-899' });
      expect(res.status).toBe(206);
      expect(await res.text()).toBe('p'.repeat(890));
    });
    test(`file() with root sends the checked file (${name})`, async () => {
      swapAfterCheck(name);
      const res = file(name, { root });
      expect(res.status).toBe(200);
      await expectChecked(res, name);
    });
  }

  test('a file or a folder above it that leaves the root is not opened', () => {
    writeFileSync(join(root, 'sub', 'small.txt'), 'p');
    const inside = openInside(join(root, 'sub', 'small.txt'), root);
    expect(inside === null).toBe(false);
    inside!.close();
    renameSync(join(root, 'sub'), join(root, 'sub-old'));
    symlinkSync(join('..', 'outside'), join(root, 'sub'));
    expect(openInside(join(root, 'sub', 'small.txt'), root)).toBe(null);
    rmSync(join(root, 'sub'));
    renameSync(join(root, 'sub-old'), join(root, 'sub'));
    rmSync(join(root, 'small.txt'));
    symlinkSync(join('..', 'outside', 'small.txt'), join(root, 'small.txt'));
    expect(openInside(join(root, 'small.txt'), root)).toBe(null);
  });
});

test('symlinks that stay in the root are followed', async () => {
  writeFileSync(join(root, 'sub', 'page.html'), '<p>page</p>');
  symlinkSync('small.txt', join(root, 'link.txt'));
  symlinkSync('sub', join(root, 'folder'));
  for (const cacheMetadata of [false, true]) {
    const mw = staticFile(root, { cacheMetadata });
    for (let i = 0; i < 2; i++) {
      expect(await (await get(mw, '/link.txt')).text()).toBe('p'.repeat(1000));
      expect(await (await get(mw, '/folder/page.html')).text()).toBe('<p>page</p>');
      expect(await (await get(mw, '/folder/page')).text()).toBe('<p>page</p>');
    }
  }
  expect(await file('link.txt', { root }).text()).toBe('p'.repeat(1000));
  expect(await file('folder/page.html', { root }).text()).toBe('<p>page</p>');
});

test.skipIf(process.platform !== 'linux')('no descriptor stays open', async () => {
  const mw = staticFile(root);
  const etag = (await get(mw, '/small.txt', {}, 'HEAD')).headers.get('etag')!;
  // Only the files of this test: with Vitest, other test files run as threads of the same process
  const open = () => readdirSync('/proc/self/fd').filter((fd) => {
    try { return readlinkSync(`/proc/self/fd/${fd}`).startsWith(realpathSync(root)); } catch { return false; }
  }).length;
  for (let i = 0; i < 50; i++) {
    await get(mw, '/small.txt', {}, 'HEAD');
    await get(mw, '/large.txt', {}, 'HEAD');
    expect((await get(mw, '/small.txt', { 'if-none-match': etag })).status).toBe(304);
    expect((await get(mw, '/small.txt', { range: 'bytes=9999-' })).status).toBe(416);
    await (await get(mw, '/small.txt')).text();
    await (await get(mw, '/large.txt')).text();
    await (await get(mw, '/large.txt')).body?.cancel();
    file('large.txt', { root, request: new Request('http://localhost/', { method: 'HEAD' }) });
    // Made, but never sent
    file('large.txt', { root });
    file(join(root, 'large.txt'));
    file(join(root, 'large.txt'), { request: new Request('http://localhost/', { headers: { range: 'bytes=0-99999' } }) });
    await get(mw, '/large.txt');
  }
  await new Promise((r) => setTimeout(r, 100));
  expect(open()).toBeLessThan(10);
});

/** Paths of every kind. The second request for a file takes the short way, and the first one never does. */
describe.skipIf(process.platform === 'win32')('the short way of staticFile()', () => {
  let base: string;
  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'bare-plain-')));
    for (const name of ['real/sub', 'out/sub', 'real-evil']) mkdirSync(join(base, name), { recursive: true });
    for (const name of ['real/a.txt', 'real/page.html', 'real/sub/index.html', 'real/.env', 'real/empty.txt', 'real/gone (deleted)', 'out/s.txt', 'out/s.html', 'out/sub/index.html', 'real-evil/s.txt']) {
      writeFileSync(join(base, name), name === 'real/empty.txt' ? '' : `content of ${name}`);
    }
    writeFileSync(join(base, 'real/large.txt'), 'l'.repeat(100_000));
    const links = {
      'link.txt': 'a.txt', 'link.bin': 'page.html', 'twice.txt': 'link.txt', folder: 'sub', 'absolute.txt': join(base, 'real/a.txt'), 'back.txt': '../root/a.txt',
      'out.txt': '../out/s.txt', 'outpage.html': '../out/s.html', outside: '../out', 'evil.txt': '../real-evil/s.txt', dangling: 'nowhere', loop: 'loop', device: '/dev/zero', '../root': 'real'
    };
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(base, 'real', name));
    execFileSync('mkfifo', [join(base, 'real/pipe')]);
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  test('gives the same replies', async () => {
    const paths = [
      '', 'a.txt', 'page', 'page.html', 'sub', 'sub/', 'sub/index', '.env', 'empty.txt', 'large.txt', 'gone%20(deleted)', 'link.txt', 'link.bin', 'twice.txt', 'folder', 'folder/index.html',
      'absolute.txt', 'back.txt', 'out.txt', 'outpage', 'outpage.html', 'outside', 'outside/', 'outside/s.txt', 'outside/s', 'evil.txt', 'dangling', 'loop', 'device', 'pipe', 'a.txt/', 'a.txt/b', 'none'
    ];
    const seen: Record<string, number> = {};
    for (const folder of ['real', 'root']) {
      for (const cacheMetadata of [false, true]) {
        const warm = staticFile(join(base, folder), { cacheMetadata });
        await get(warm, '/a.txt');
        for (const path of paths) {
          for (const [method, headers] of [['GET', {}], ['HEAD', {}], ['GET', { range: 'bytes=1-3' }], ['GET', { 'if-none-match': '*' }]] as const) {
            const show = async (mw: any) => {
              const res = await get(mw, `/${path}`, headers, method);
              return { status: res.status, headers: [...res.headers], body: await res.text() };
            };
            const reply = await show(warm);
            expect({ folder, path, method, headers, reply }).toEqual({ folder, path, method, headers, reply: await show(staticFile(join(base, folder), { cacheMetadata })) });
            expect(reply.body).not.toMatch(/content of (?:out|real-evil|real\/\.env)/);
            if (method === 'GET' && !('range' in headers) && !('if-none-match' in headers)) seen[path] = reply.status;
          }
        }
      }
    }
    expect([seen['a.txt'], seen['folder/index.html'], seen['twice.txt'], seen['out.txt'], seen['outside/s.txt'], seen['evil.txt'], seen.pipe, seen.none]).toEqual([200, 200, 200, 403, 403, 403, 404, 404]);
  });

  test('a folder that becomes a link out of the root is refused at once', async () => {
    const mw = staticFile(join(base, 'real'), { cacheMetadata: true });
    for (let i = 0; i < 2; i++) expect((await get(mw, '/sub/index.html')).status).toBe(200);
    renameSync(join(base, 'real/sub'), join(base, 'real/sub-old'));
    symlinkSync('../out/sub', join(base, 'real/sub'));
    expect((await get(mw, '/sub/index.html')).status).toBe(403);
    rmSync(join(base, 'real/sub'));
    renameSync(join(base, 'real/sub-old'), join(base, 'real/sub'));
    expect((await get(mw, '/sub/index.html')).status).toBe(200);
  });

  test.skipIf(process.platform !== 'linux')('is only for files in the root', () => {
    const root = join(base, 'real');
    for (const [name, target] of [['a.txt', 'a.txt'], ['twice.txt', 'a.txt'], ['folder/index.html', 'sub/index.html'], ['gone (deleted)', 'gone (deleted)']] as const) {
      const opened = openPlain(join(root, name), root);
      expect(opened?.realFile).toBe(join(root, target));
      opened!.close();
    }
    for (const name of ['out.txt', 'outside/s.txt', 'evil.txt', 'sub', 'pipe', 'device', 'dangling', 'none']) expect({ name, opened: openPlain(join(root, name), root) }).toEqual({ name, opened: null });
  });
});
