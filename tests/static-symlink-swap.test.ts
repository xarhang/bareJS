import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { file, staticFile } from '../src';
import { runtime, setRuntime } from '../src/runtime';
import { openInside } from '../src/utils/open-inside';

const isBun = runtime.name === 'bun';
let dir: string;
let root: string;
const original = runtime;

const get = (mw: any, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Response> =>
  mw(
    { req: new Request(`http://localhost${path}`, { method, headers }), status: (status: number) => ({ send: (b: string) => new Response(b, { status }) }) },
    () => new Response('missing', { status: 404 })
  );

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'bare-swap-')));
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
afterEach(() => setRuntime(original));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Swaps the file for a symlink after `staticFile()` and `file()` have checked its path */
const swapAfterCheck = (name: string): void => {
  setRuntime({
    ...original,
    openFile(path: string) {
      rmSync(join(root, name), { force: true });
      symlinkSync(join('..', 'outside', name), join(root, name));
      return original.openFile(path);
    }
  });
};

/** A small file was already read. A large one is opened again to send it, and the reply is cut when it is not the same file. */
const expectChecked = async (res: Response, name: string): Promise<void> => {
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
