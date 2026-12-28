import { afterAll, afterEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createNegotiator } from '../src/utils/accept-encoding';
import { canSendOpened, isExactName, isInside, lookAt, openInside, openPlain, openSibling } from '../src/utils/open-inside';
import { staticFile } from '../src/utils/static';
import { runtime, setRuntime } from '../src/runtime';
import { LazyContext, LazyReply, LazyRequest } from '../src/core/lazy-request';

const baseRuntime = runtime;
const isLinux = process.platform === 'linux';
const isWin = process.platform === 'win32';
const isRealBun = typeof process.versions?.bun === 'string';
const tempDirs: string[] = [];
/** Open files of these tests. The process opens others at any time, for example for its test runner. */
const openFiles = (): number => {
  const dirs = tempDirs.map((dir) => realpathSync(dir) + sep);
  return readdirSync('/proc/self/fd').filter((fd) => {
    try {
      const file = readlinkSync(`/proc/self/fd/${fd}`);
      return dirs.some((dir) => file.startsWith(dir));
    } catch {
      return false;
    }
  }).length;
};

const makeTempDir = (prefix: string): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
};

const makeCtx = (
  url: string,
  opts: { method?: string; headers?: Record<string, string>; fallback?: boolean } = {}
) => {
  const hdrs = new Headers(opts.headers ?? {});
  const req: any = {
    method: opts.method ?? 'GET',
    url,
    headers: { get: (k: string) => hdrs.get(k) }
  };
  return {
    req,
    _isStaticFallback: Boolean(opts.fallback),
    status(code: number) {
      return {
        send: (body: string) => new Response(body, { status: code })
      };
    }
  };
};

const callMw = async (
  mw: any,
  url: string,
  opts: { method?: string; headers?: Record<string, string>; fallback?: boolean; nextRes?: Response | undefined } = {}
): Promise<Response | undefined> => {
  const ctx = makeCtx(url, opts);
  const next = () => (opts.nextRes !== undefined ? opts.nextRes : new Response('next-404', { status: 404 }));
  return mw(ctx, next);
};

const setMtimeSeconds = (path: string, sec: number): void => {
  const d = new Date(sec * 1000);
  utimesSync(path, d, d);
};

afterEach(() => {
  setRuntime(baseRuntime);
});

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('mutation-static: accept-encoding', () => {
  it('handles caching, empty segments, exact length and capacity bounds', () => {
    const neg = createNegotiator(['br', 'gzip']);
    // Cache hit returns the exact same array reference
    const first = neg('br, gzip');
    expect(first).toEqual(['br', 'gzip']);
    expect(neg('br, gzip')).toBe(first);

    // Empty comma-separated segments are ignored (even if an empty name is present in offered)
    expect(neg(', , gzip;q=0.8, , br;q=0.9, ')).toEqual(['br', 'gzip']);
    expect(createNegotiator(['', 'br'])(', br')).toEqual(['br']);

    // Wildcard, q=0, invalid q, explicit identity placement
    expect(neg('*, br;q=0')).toEqual(['gzip']);
    expect(neg('gzip;q=0.5, identity;q=0.9, br;q=abc')).toEqual(['br', 'identity', 'gzip']);

    // Length boundary: 128 IS cached, 129 is NOT cached
    const len128 = 'gzip' + ' '.repeat(124);
    expect(len128.length).toBe(128);
    const c128a = neg(len128);
    const c128b = neg(len128);
    expect(c128a).toEqual(['gzip']);
    expect(c128b).toBe(c128a);

    const len129 = 'gzip' + ' '.repeat(125);
    expect(len129.length).toBe(129);
    const c129a = neg(len129);
    const c129b = neg(len129);
    expect(c129a).toEqual(['gzip']);
    expect(c129b).not.toBe(c129a);

    // Capacity boundary: 64 distinct cached entries (first + len128 = 2 already inserted)
    const negCap = createNegotiator(['br', 'gzip']);
    const keys: string[] = [];
    for (let i = 0; i < 65; i++) {
      keys.push(`x${i}, br`);
    }
    const firstRefs = keys.map((k) => negCap(k));
    // First 64 entries are cached (same reference)
    expect(negCap(keys[0]!)).toBe(firstRefs[0]);
    expect(negCap(keys[63]!)).toBe(firstRefs[63]);
    // 65th entry exceeds known.size < 64 so it is NOT cached
    expect(negCap(keys[64]!)).not.toBe(firstRefs[64]);
  });
});

describe('mutation-static: open-inside', () => {
  it('checks canSendOpened and isInside boundaries', () => {
    setRuntime({ ...baseRuntime, name: 'bun' });
    expect(canSendOpened(65536)).toBe(true);
    expect(canSendOpened(65537)).toBe(false);

    setRuntime({ ...baseRuntime, name: 'node' });
    expect(canSendOpened(65537)).toBe(true);
    expect(canSendOpened(10_000_000)).toBe(true);

    const root = makeTempDir('bare-open-inside-');
    expect(isInside(root, root)).toBe(true);
    expect(isInside(join(root, 'a.txt'), root)).toBe(true);
    expect(isInside(root + '-evil/a.txt', root)).toBe(false);
    expect(isInside(join(root, 'a.txt'), root + sep)).toBe(true);
  });

  it.skipIf(isWin)('exercises isExactName on linux and simulated non-linux', () => {
    const dir = makeTempDir('bare-exact-');
    const root = join(dir, 'root');
    mkdirSync(join(root, 'sub'), { recursive: true });
    const filePath = join(root, 'sub', 'a.txt');
    writeFileSync(filePath, 'ok');
    const linkPath = join(root, 'sub', 'lnk');
    symlinkSync(filePath, linkPath);

    if (isLinux) {
      // On Linux short-circuit returns true even when asked != realFile
      expect(isExactName('wrong/name.txt', filePath, root)).toBe(true);
    }

    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
      // Exact match fast path
      expect(isExactName(join('sub', 'a.txt'), filePath, root)).toBe(true);
      // Symlink target differs from join(root, asked), forcing loop + readdirSync check
      expect(isExactName(join('sub', 'lnk'), filePath, root)).toBe(true);
      // Empty segment inside asked is skipped
      expect(isExactName(`sub${sep}${sep}lnk`, filePath, root)).toBe(true);
      // Case mismatch fails exact check
      expect(isExactName(join('sub', 'A.TXT'), filePath, root)).toBe(false);
      // Non-existent symlink name fails exact check
      expect(isExactName(join('sub', 'LNK'), filePath, root)).toBe(false);
    } finally {
      if (origPlatform) Object.defineProperty(process, 'platform', origPlatform);
    }
  });

  it.skipIf(isWin)('handles openPlain, openSibling, lookAt, fd cleanup, and large/truncated reads', async () => {
    const dir = makeTempDir('bare-open-ops-');
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const small = join(root, 'small.txt');
    writeFileSync(small, 'hello world');
    const exact64k = join(root, '64k.bin');
    writeFileSync(exact64k, 'a'.repeat(65536));
    const big70k = join(root, '70k.bin');
    writeFileSync(big70k, 'b'.repeat(70000));
    const outFile = join(outside, 'secret.txt');
    writeFileSync(outFile, 'secret');
    const escapeLink = join(root, 'escape.txt');
    symlinkSync(outFile, escapeLink);
    const subDir = join(root, 'dir');
    mkdirSync(subDir);

    expect(lookAt(join(root, 'missing.txt'))).toBeUndefined();
    expect(lookAt(escapeLink)?.isSymbolicLink()).toBe(true);
    expect(lookAt(small)?.isFile()).toBe(true);

    // openPlain rejects directory, missing, outside symlink, and >64KB on bun
    expect(openPlain(subDir, root)).toBeNull();
    expect(openPlain(escapeLink, root)).toBeNull();
    setRuntime({ ...baseRuntime, name: 'bun' });
    expect(openPlain(big70k, root)).toBeNull();

    // openSibling rejects symlink via O_NOFOLLOW and accepts plain file
    expect(openSibling(escapeLink, root)).toBeNull();
    const sib = openSibling(small, root);
    if (isLinux) {
      expect(sib).not.toBeNull();
      expect(sib!.body(small, 0, 5).toString()).toBe('hello');
    } else {
      expect(sib).toBeNull();
    }

    // Ensure rejected opens do not leak file descriptors (on Linux /proc/self/fd)
    if (isLinux) {
      const fdsBefore = openFiles();
      for (let i = 0; i < 40; i++) {
        expect(openPlain(escapeLink, root)).toBeNull();
      }
      const fdsAfter = openFiles();
      expect(fdsAfter - fdsBefore).toBeLessThan(10);
    }

    // Exact 65536 bytes takes read-at-once path (returns Uint8Array/Buffer)
    const opened64 = openInside(exact64k, root)!;
    const body64 = opened64.body(exact64k, 0, 65536);
    expect(body64 instanceof Uint8Array).toBe(true);
    expect(body64.length).toBe(65536);

    // Truncated file throws when readSync returns 0.
    // On Bun, isolate in a SIGKILL-bounded child process so mutating `if (n === 0)`
    // into a tight synchronous loop cannot ignore SIGTERM during mutation testing.
    const trunc = join(root, 'trunc.txt');
    writeFileSync(trunc, 'x'.repeat(100));
    if (isRealBun) {
      const openInsidePath = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'utils', 'open-inside.ts')).href;
      const script = [
        `import { truncateSync } from 'node:fs';`,
        `import { openInside } from ${JSON.stringify(openInsidePath)};`,
        `const opened = openInside(${JSON.stringify(trunc)}, ${JSON.stringify(root)});`,
        `truncateSync(${JSON.stringify(trunc)}, 10);`,
        `try { opened.body(${JSON.stringify(trunc)}, 0, 100); process.exit(2); }`,
        `catch (e) { process.exit(String(e?.message ?? '').includes('shorter') ? 0 : 3); }`
      ].join('\n');
      const out = spawnSync(process.execPath, ['-e', script], {
        timeout: 2000,
        killSignal: 'SIGKILL',
        encoding: 'utf8'
      });
      expect(out.error).toBeUndefined();
      expect(out.status).toBe(0);
    } else {
      const openedTrunc = openInside(trunc, root)!;
      truncateSync(trunc, 10);
      expect(() => openedTrunc.body(trunc, 0, 100)).toThrow('shorter');
    }

    // Bun large-file branch calls handle.full vs handle.slice accurately
    const calls: string[] = [];
    setRuntime({
      ...baseRuntime,
      name: 'bun',
      openFile(path: string) {
        const real = baseRuntime.openFile(path);
        return {
          ...real,
          full(size: number) {
            calls.push(`full:${size}`);
            return real.full(size);
          },
          slice(start: number, end: number) {
            calls.push(`slice:${start}:${end}`);
            return real.slice(start, end);
          }
        };
      }
    });
    const b1 = openInside(big70k, root)!;
    b1.body(big70k, 0, 70000);
    const b2 = openInside(big70k, root)!;
    b2.body(big70k, 10, 70000);
    const b3 = openInside(big70k, root)!;
    b3.body(big70k, 0, 69990);
    expect(calls).toEqual(['full:70000', 'slice:10:70000', 'slice:0:69990']);

    // Node lazyFileStream branch verifies ino, size, mtimeMs, and missing file
    setRuntime({ ...baseRuntime, name: 'node' });
    const streamTarget = join(root, 'stream.bin');
    writeFileSync(streamTarget, 'z'.repeat(70000));
    setMtimeSeconds(streamTarget, 1700000000);

    const readStream = async (s: any): Promise<Uint8Array> => new Uint8Array(await new Response(s).arrayBuffer());

    // Unchanged file reads cleanly
    const sOk = openInside(streamTarget, root)!.body(streamTarget, 0, 70000);
    expect((await readStream(sOk)).length).toBe(70000);

    // Same size & mtime but replaced inode fails
    const sIno = openInside(streamTarget, root)!.body(streamTarget, 0, 70000);
    const replacement = join(root, 'replacement.bin');
    writeFileSync(replacement, 'w'.repeat(70000));
    setMtimeSeconds(replacement, 1700000000);
    renameSync(replacement, streamTarget);
    await expect(readStream(sIno)).rejects.toThrow('changed before it was sent');

    // Same inode & mtime but changed size fails
    const sSize = openInside(streamTarget, root)!.body(streamTarget, 0, 70000);
    writeFileSync(streamTarget, 'w'.repeat(70001));
    setMtimeSeconds(streamTarget, 1700000000);
    await expect(readStream(sSize)).rejects.toThrow('changed before it was sent');

    // Same inode & size but changed mtime fails and closes reopened fd (no leak)
    const fdsBeforeMtime = isLinux ? openFiles() : 0;
    const mtimeStreams: any[] = [];
    for (let i = 0; i < 25; i++) {
      mtimeStreams.push(openInside(streamTarget, root)!.body(streamTarget, 0, 70001));
    }
    setMtimeSeconds(streamTarget, 1700000010);
    for (const strm of mtimeStreams) {
      await expect(readStream(strm)).rejects.toThrow('changed before it was sent');
    }
    if (isLinux) {
      expect(openFiles() - fdsBeforeMtime).toBeLessThan(10);
    }

    // Missing file fails cleanly without throwing unhandled error
    const fdsBeforeMissing = isLinux ? openFiles() : 0;
    const missingStreams: any[] = [];
    for (let i = 0; i < 15; i++) {
      missingStreams.push(openInside(streamTarget, root)!.body(streamTarget, 0, 70001));
    }
    rmSync(streamTarget);
    for (const strm of missingStreams) {
      await expect(readStream(strm)).rejects.toThrow(/ENOENT|changed before it was sent/);
    }
    if (isLinux) {
      expect(openFiles() - fdsBeforeMissing).toBeLessThan(10);
    }

    // Replaced with a file outside root -> again is null -> closed/rejected cleanly
    const sEsc = openInside(big70k, root)!.body(big70k, 0, 70000);
    const bigBak = join(root, 'big70k.bak');
    renameSync(big70k, bigBak);
    symlinkSync(outFile, big70k);
    await expect(readStream(sEsc)).rejects.toThrow('changed before it was sent');
    rmSync(big70k);
    renameSync(bigBak, big70k);

    // Ensure openInside fd leak check on rejected open (symlink escaping root)
    if (isLinux) {
      const fdsBefore = openFiles();
      for (let i = 0; i < 30; i++) {
        expect(openInside(escapeLink, root)).toBeNull();
      }
      expect(openFiles() - fdsBefore).toBe(0);
    }
  });
});

describe('mutation-static: staticFile', () => {
  it('handles MIME type lookup boundaries and cache cap', async () => {
    const dir = makeTempDir('bare-static-mime-');
    writeFileSync(join(dir, 'noext'), 'plain');
    writeFileSync(join(dir, '.well-known'), 'wk');
    // Extension length == 16 ('.' + 15 chars) IS cached; length == 17 ('.' + 16 chars) is NOT
    writeFileSync(join(dir, 'a.' + 'x'.repeat(15)), 'e16');
    writeFileSync(join(dir, 'b.' + 'y'.repeat(16)), 'e17');
    mkdirSync(join(dir, '.well-known-dir'));
    writeFileSync(join(dir, '.well-known-dir', 'c'), 'ok');

    let openCalls = 0;
    setRuntime({
      ...baseRuntime,
      openFile(path: string) {
        openCalls++;
        return baseRuntime.openFile(path);
      }
    });
    const mw = staticFile(dir, { cacheMetadata: false });

    // Leading-dot file name (/.well-known) has dot === lastIndexOf(sep)+1, so it is NOT cached
    openCalls = 0;
    expect((await callMw(mw, 'http://localhost/.well-known'))!.status).toBe(200);
    expect((await callMw(mw, 'http://localhost/.well-known'))!.status).toBe(200);
    expect(openCalls).toBe(2);

    // No extension calls openFile every time
    openCalls = 0;
    expect((await callMw(mw, 'http://localhost/noext'))!.status).toBe(200);
    expect((await callMw(mw, 'http://localhost/noext'))!.status).toBe(200);
    expect(openCalls).toBe(2);

    // Extension of length 16 (15 chars after dot) caches type on second request
    openCalls = 0;
    expect((await callMw(mw, 'http://localhost/a.' + 'x'.repeat(15)))!.status).toBe(200);
    expect((await callMw(mw, 'http://localhost/a.' + 'x'.repeat(15)))!.status).toBe(200);
    expect(openCalls).toBe(1);

    // Extension of length 17 (16 chars after dot) is NOT cached
    openCalls = 0;
    expect((await callMw(mw, 'http://localhost/b.' + 'y'.repeat(16)))!.status).toBe(200);
    expect((await callMw(mw, 'http://localhost/b.' + 'y'.repeat(16)))!.status).toBe(200);
    expect(openCalls).toBe(2);

    // Exact knownTypes cache cap (256 cached, 257th NOT cached) in a fresh module instance
    for (let i = 0; i < 257; i++) {
      writeFileSync(join(dir, `f.e${i}`), 'v');
    }
    if (isRealBun) {
      const staticUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'utils', 'static.ts')).href;
      const runtimeUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'runtime', 'index.ts')).href;
      const script = [
        `import { staticFile } from ${JSON.stringify(staticUrl)};`,
        `import { runtime, setRuntime } from ${JSON.stringify(runtimeUrl)};`,
        `const orig = runtime;`,
        `let calls = 0;`,
        `setRuntime({ ...orig, openFile(p) { calls++; return orig.openFile(p); } });`,
        `const mw = staticFile(${JSON.stringify(dir)}, { cacheMetadata: false });`,
        `const hit = (name) => mw({ req: { method: 'GET', url: 'http://localhost/' + name, headers: { get: () => null } }, status: (c) => ({ send: (b) => new Response(b, { status: c }) }) }, () => new Response('404', { status: 404 }));`,
        `for (let i = 0; i < 257; i++) await hit('f.e' + i);`,
        `calls = 0; await hit('f.e255'); const c255 = calls;`,
        `calls = 0; await hit('f.e256'); const c256 = calls;`,
        `process.exit(c255 === 0 && c256 === 1 ? 0 : 1);`
      ].join('\n');
      const out = spawnSync(process.execPath, ['-e', script], { timeout: 10000, encoding: 'utf8' });
      expect(out.status).toBe(0);
    }
  });

  it.skipIf(isWin)('covers precompressed openVariant and openVariantFirst branches', async () => {
    const dir = makeTempDir('bare-static-pre-');
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(join(root, 'sub'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const origTime = 1700000000;
    const orig = join(root, 'app.js');
    writeFileSync(orig, 'console.log("hello world");'.repeat(20));
    setMtimeSeconds(orig, origTime);

    // Smaller, newer .gz variant
    writeFileSync(orig + '.gz', 'GZ-SMALL');
    setMtimeSeconds(orig + '.gz', origTime + 10);

    // Escaping .br symlink (should be rejected by openVariant & openVariantFirst)
    const outBr = join(outside, 'app.js.br');
    writeFileSync(outBr, 'BR-OUT');
    setMtimeSeconds(outBr, origTime + 10);
    symlinkSync(outBr, orig + '.br');

    // First request (before knownRealRoot is set) goes through openVariant
    const mwFirst = staticFile(root, { precompressed: true, cacheMetadata: false });
    const rEsc = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(rEsc!.status).toBe(200);
    expect(rEsc!.headers.get('content-encoding')).toBe('gzip');

    // identity ranked ahead of br/gzip stops negotiation and sends uncompressed
    const rId = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'identity;q=1, br;q=0.5, gzip;q=0.5' } });
    expect(rId!.status).toBe(200);
    expect(rId!.headers.get('content-encoding')).toBeNull();

    // Missing .br, valid .gz on warm root (openVariantFirst)
    rmSync(orig + '.br');
    const rGz = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(rGz!.headers.get('content-encoding')).toBe('gzip');
    expect(await rGz!.text()).toBe('GZ-SMALL');

    // Empty .br (0 bytes), equal-size .br, and directory .br are rejected
    writeFileSync(orig + '.br', '');
    setMtimeSeconds(orig + '.br', origTime + 10);
    const rEmptyBr = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'br' } });
    expect(rEmptyBr!.headers.get('content-encoding')).toBeNull();

    writeFileSync(orig + '.br', 'console.log("hello world");'.repeat(20));
    setMtimeSeconds(orig + '.br', origTime + 10);
    const rEqBr = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'br' } });
    expect(rEqBr!.headers.get('content-encoding')).toBeNull();

    // Replace .br with directory
    rmSync(orig + '.br');
    mkdirSync(orig + '.br');
    const rDirBr = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'br, gzip' } });
    expect(rDirBr!.headers.get('content-encoding')).toBe('gzip');
    rmSync(orig + '.br', { recursive: true });

    // Large original (>64KB) with large .br variant (>64KB on bun hits !canSendOpened)
    const bigOrig = join(root, 'big.js');
    writeFileSync(bigOrig, 'a'.repeat(100_000));
    setMtimeSeconds(bigOrig, origTime);
    writeFileSync(bigOrig + '.br', 'b'.repeat(70_000));
    setMtimeSeconds(bigOrig + '.br', origTime + 10);
    setRuntime({ ...baseRuntime, name: 'bun' });
    const mwBig = staticFile(root, { precompressed: true, cacheMetadata: false });
    const rBig = await callMw(mwBig, 'http://localhost/big.js', { headers: { 'accept-encoding': 'br' } });
    expect(rBig!.status).toBe(200);
    expect(rBig!.headers.get('content-encoding')).toBe('br');
    expect((await rBig!.text()).length).toBe(70_000);

    // Warm root + openVariantFirst fallback when .br is a symlink inside root (O_NOFOLLOW -> null -> openVariant)
    const inTarget = join(root, 'inside.br');
    writeFileSync(inTarget, 'BR-IN');
    setMtimeSeconds(inTarget, origTime + 10);
    symlinkSync(inTarget, orig + '.br');
    const rInSym = await callMw(mwFirst, 'http://localhost/app.js', { headers: { 'accept-encoding': 'br' } });
    expect(rInSym!.status).toBe(200);
    expect(rInSym!.headers.get('content-encoding')).toBe('br');
    expect(await rInSym!.text()).toBe('BR-IN');

    // Empty original file skips accept-encoding negotiation
    writeFileSync(join(root, 'empty.js'), '');
    writeFileSync(join(root, 'empty.js.br'), 'x');
    const rEmptyOrig = await callMw(mwFirst, 'http://localhost/empty.js', { headers: { 'accept-encoding': 'br' } });
    expect(rEmptyOrig!.status).toBe(200);
    expect(rEmptyOrig!.headers.get('content-encoding')).toBeNull();
    expect(await rEmptyOrig!.text()).toBe('');

    // Directory index.html with precompressed variant (openVariant on directory)
    const idx = join(root, 'sub', 'index.html');
    writeFileSync(idx, '<p>hello index</p>'.repeat(20));
    setMtimeSeconds(idx, origTime);
    writeFileSync(idx + '.br', 'IDX-BR');
    setMtimeSeconds(idx + '.br', origTime + 10);
    const rIdx = await callMw(mwFirst, 'http://localhost/sub/', { headers: { 'accept-encoding': 'br' } });
    expect(rIdx!.status).toBe(200);
    expect(rIdx!.headers.get('content-encoding')).toBe('br');
    expect(await rIdx!.text()).toBe('IDX-BR');
  });

  it.skipIf(isWin)('covers SPA fallback, URL validation, dotfiles, clean URLs, and directory rules', async () => {
    const dir = makeTempDir('bare-static-spa-');
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(join(root, 'dir'), { recursive: true });
    mkdirSync(join(root, 'badidx', 'index.html'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outHtml = join(outside, 'secret.html');
    writeFileSync(outHtml, 'OUT');
    writeFileSync(join(root, 'index.html'), '<h1>SPA</h1>'.repeat(10));
    writeFileSync(join(root, 'empty.html'), '');
    writeFileSync(join(root, 'noext'), 'raw');
    writeFileSync(join(root, 'page.html'), '<h1>PAGE</h1>');
    writeFileSync(join(root, '.env'), 'SECRET=1');
    symlinkSync(outHtml, join(root, 'esc.html'));

    const mw = staticFile(root, { spa: true, cacheMetadata: false });

    // Non-GET/HEAD passes straight through
    const postRes = await callMw(mw, 'http://localhost/page.html', {
      method: 'POST',
      nextRes: new Response('posted', { status: 201 })
    });
    expect(postRes!.status).toBe(201);

    // URL without slash after scheme resolves to rootDir index.html
    expect((await callMw(mw, 'http://localhost'))!.status).toBe(200);

    // Malformed percent encoding and null byte return 400
    expect((await callMw(mw, 'http://localhost/%E0%A4%A'))!.status).toBe(400);
    expect((await callMw(mw, 'http://localhost/a%00b'))!.status).toBe(400);

    // Dotfile with _isStaticFallback=true triggers SPA fallback; false returns next()
    expect(await (await callMw(mw, 'http://localhost/.env', { fallback: true }))!.text()).toContain('SPA');
    expect((await callMw(mw, 'http://localhost/.env', { fallback: false }))!.status).toBe(404);

    // Disguised escapes / odd segments
    expect((await callMw(mw, 'http://localhost/%70age.html', { fallback: false }))!.status).toBe(404);
    expect(await (await callMw(mw, 'http://localhost/%70age.html', { fallback: true }))!.text()).toContain('SPA');
    expect((await callMw(mw, 'http://localhost/dir/../page.html', { fallback: false }))!.status).toBe(404);
    expect((await callMw(mw, 'http://localhost//page.html', { fallback: false }))!.status).toBe(404);

    // Clean URL works; .html missing does NOT serve .html.html
    expect(await (await callMw(mw, 'http://localhost/page'))!.text()).toBe('<h1>PAGE</h1>');
    writeFileSync(join(root, 'dup.html.html'), 'DUP');
    expect((await callMw(mw, 'http://localhost/dup.html', { fallback: false }))!.status).toBe(404);

    // Directory whose index.html is itself a directory returns 404
    expect((await callMw(mw, 'http://localhost/badidx', { fallback: false }))!.status).toBe(404);

    // Downstream non-404 response is preserved even with spa: true
    const okNext = await callMw(mw, 'http://localhost/missing', {
      fallback: true,
      nextRes: new Response('api-ok', { status: 200 })
    });
    expect(await okNext!.text()).toBe('api-ok');

    // spa: false returns downstream 404
    const mwNoSpa = staticFile(root, { spa: false, cacheMetadata: false });
    expect((await callMw(mwNoSpa, 'http://localhost/missing', { fallback: true }))!.status).toBe(404);

    // spaFallback outside root returns downstream
    const mwOutFb = staticFile(root, { spa: true, spaFallback: '../outside/secret.html', cacheMetadata: false });
    expect((await callMw(mwOutFb, 'http://localhost/missing', { fallback: true }))!.status).toBe(404);

    // spaFallback symlink escaping root returns downstream
    const mwEscFb = staticFile(root, { spa: true, spaFallback: 'esc.html', cacheMetadata: false });
    expect((await callMw(mwEscFb, 'http://localhost/missing', { fallback: true }))!.status).toBe(404);

    // spaFallback pointing to directory returns downstream
    const mwDirFb = staticFile(root, { spa: true, spaFallback: 'dir', cacheMetadata: false });
    expect((await callMw(mwDirFb, 'http://localhost/missing', { fallback: true }))!.status).toBe(404);

    // spaFallback pointing to 0-byte file returns empty 200
    const mwEmptyFb = staticFile(root, { spa: true, spaFallback: 'empty.html', cacheMetadata: false });
    const rEmptyFb = await callMw(mwEmptyFb, 'http://localhost/missing', { fallback: true });
    expect(rEmptyFb!.status).toBe(200);
    expect(await rEmptyFb!.text()).toBe('');

    // spaFallback with empty content-type falls back to text/html; charset=utf-8
    setRuntime({
      ...baseRuntime,
      openFile(path: string) {
        return { ...baseRuntime.openFile(path), type: '' };
      }
    });
    const mwNoExtFb = staticFile(root, { spa: true, spaFallback: 'noext', cacheMetadata: false });
    const rNoExtFb = await callMw(mwNoExtFb, 'http://localhost/missing', { fallback: true });
    expect(rNoExtFb!.status).toBe(200);
    expect(rNoExtFb!.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  it.skipIf(isWin)('covers metadata cache revalidation, LRU/TTL, symlink swaps, and LazyReply', async () => {
    const dir = makeTempDir('bare-static-cache-');
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const outFile = join(outside, 'secret.txt');
    writeFileSync(outFile, 'TOPSECRET');

    const a = join(root, 'a.txt');
    const b = join(root, 'b.txt');
    const c = join(root, 'c.txt');
    const d = join(root, 'd.txt');
    const sym = join(root, 'sym.txt');
    writeFileSync(a, '11111');
    setMtimeSeconds(a, 1700000000);
    writeFileSync(b, '22222');
    writeFileSync(c, '33333');
    writeFileSync(d, '44444');
    symlinkSync(b, sym);

    // Use node driver so openPlain can be bypassed? Wait: on Linux with bun, openPlain skips when !canReadProc or >64KB,
    // so use a >64KB file on bun OR a symlink so metaCache is actively populated and validated!
    setRuntime({ ...baseRuntime, name: 'bun' });
    const big = join(root, 'big.txt');
    writeFileSync(big, 'x'.repeat(70000));
    setMtimeSeconds(big, 1700000000);

    const mw = staticFile(root, { cacheMetadata: { maxEntries: 2, ttlMs: 10000 }, spa: true });

    // Populate cache with big.txt and sym.txt (first request warms knownRealRoot and caches big.txt)
    const rBig1 = await callMw(mw, 'http://localhost/big.txt');
    expect(rBig1!.status).toBe(200);
    const etag1 = rBig1!.headers.get('etag');

    // Cache hit with ONLY size changed (same mtime) updates body & etag
    writeFileSync(big, 'x'.repeat(70005));
    setMtimeSeconds(big, 1700000000);
    const rBig2 = await callMw(mw, 'http://localhost/big.txt');
    expect((await rBig2!.text()).length).toBe(70005);
    expect(rBig2!.headers.get('etag')).not.toBe(etag1);

    // Cache hit with ONLY mtime changed (same size) updates etag
    const etag2 = rBig2!.headers.get('etag');
    setMtimeSeconds(big, 1700000050);
    const rBig3 = await callMw(mw, 'http://localhost/big.txt');
    expect(rBig3!.headers.get('etag')).not.toBe(etag2);

    // Cache hit when symlink target changes INSIDE root invalidates cache and serves new target
    const rSym1 = await callMw(mw, 'http://localhost/sym.txt');
    expect(await rSym1!.text()).toBe('22222');
    rmSync(sym);
    symlinkSync(c, sym);
    const rSym2 = await callMw(mw, 'http://localhost/sym.txt');
    expect(await rSym2!.text()).toBe('33333');

    // Cache hit when symlink is retargeted OUTSIDE root returns 403
    rmSync(sym);
    symlinkSync(outFile, sym);
    const rSymEsc = await callMw(mw, 'http://localhost/sym.txt');
    expect(rSymEsc!.status).toBe(403);

    // Cache hit when cached file is replaced by a directory returns 404 (or SPA fallback)
    const replDir = join(root, 'repl.txt');
    writeFileSync(replDir, 'y'.repeat(70000));
    expect((await callMw(mw, 'http://localhost/repl.txt'))!.status).toBe(200);
    rmSync(replDir);
    mkdirSync(replDir);
    expect((await callMw(mw, 'http://localhost/repl.txt', { fallback: false }))!.status).toBe(404);

    // Evict cache with maxEntries: 2 by adding a third >64KB file (no error, serves cleanly)
    const big2 = join(root, 'big2.txt');
    const big3 = join(root, 'big3.txt');
    writeFileSync(big2, 'm'.repeat(70000));
    writeFileSync(big3, 'n'.repeat(70000));
    expect((await callMw(mw, 'http://localhost/big2.txt'))!.status).toBe(200);
    expect((await callMw(mw, 'http://localhost/big3.txt'))!.status).toBe(200);

    // Short TTL expiry path
    const mwTtl = staticFile(root, { cacheMetadata: { maxEntries: 10, ttlMs: 1 } });
    expect((await callMw(mwTtl, 'http://localhost/big2.txt'))!.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
    expect((await callMw(mwTtl, 'http://localhost/big2.txt'))!.status).toBe(200);

    // LazyContext returns LazyReply instance for small Uint8Array body
    const lazyReq = new LazyRequest(
      'http://localhost/a.txt',
      'GET',
      { rawHeaders: [] } as any,
      false,
      false,
      1024,
      () => new Request('http://localhost/a.txt'),
      () => new ReadableStream()
    );
    const lazyCtx = new LazyContext(false, lazyReq);
    const lazyRes = await mw(lazyCtx, () => new Response('miss', { status: 404 }));
    expect(lazyRes instanceof LazyReply).toBe(true);
    expect(lazyRes.status).toBe(200);
    expect(await lazyRes.text()).toBe('11111');
  });

  it('covers Range validation, suffix ranges, empty file, and large slice boundaries', async () => {
    const dir = makeTempDir('bare-static-range-');
    writeFileSync(join(dir, 'ten.txt'), '0123456789');
    writeFileSync(join(dir, 'empty.txt'), '');
    writeFileSync(join(dir, 'noext'), '0123456789');
    writeFileSync(join(dir, 'big.bin'), 'A'.repeat(70000));

    const mw = staticFile(dir, { cacheMetadata: false });

    // Empty file with Range returns 200 (not 416)
    const rEmpty = await callMw(mw, 'http://localhost/empty.txt', { headers: { range: 'bytes=0-0' } });
    expect(rEmpty!.status).toBe(200);

    // Invalid range syntax -> 416
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=0-1-2' } }))!.status).toBe(416);
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=-' } }))!.status).toBe(416);
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=a-2' } }))!.status).toBe(416);
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=0-b' } }))!.status).toBe(416);
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=-0' } }))!.status).toBe(416);
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=5-2' } }))!.status).toBe(416);
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=10-10' } }))!.status).toBe(416);

    // Valid suffix range and single-byte start===end
    const rSuffix = await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=-4' } });
    expect(rSuffix!.status).toBe(206);
    expect(await rSuffix!.text()).toBe('6789');

    const rSingle = await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=5-5' } });
    expect(rSingle!.status).toBe(206);
    expect(rSingle!.headers.get('content-type')).toContain('text/plain');
    expect(await rSingle!.text()).toBe('5');

    // No extension still gets 206 with range
    const rNoExt = await callMw(mw, 'http://localhost/noext', { headers: { range: 'bytes=0-2' } });
    expect(rNoExt!.status).toBe(206);
    expect(await rNoExt!.text()).toBe('012');

    // Large file full GET vs Range slice exercises runtime.openFile().full vs slice
    const calls: string[] = [];
    setRuntime({
      ...baseRuntime,
      name: 'bun',
      openFile(path: string) {
        const real = baseRuntime.openFile(path);
        return {
          ...real,
          full(size: number) {
            calls.push(`full:${size}`);
            return real.full(size);
          },
          slice(start: number, end: number) {
            calls.push(`slice:${start}:${end}`);
            return real.slice(start, end);
          }
        };
      }
    });
    const mwBig = staticFile(dir, { cacheMetadata: false });
    const rFull = await callMw(mwBig, 'http://localhost/big.bin');
    expect(rFull!.status).toBe(200);
    expect((await rFull!.text()).length).toBe(70000);
    const rSlice = await callMw(mwBig, 'http://localhost/big.bin', { headers: { range: 'bytes=10-69999' } });
    expect(rSlice!.status).toBe(206);
    expect((await rSlice!.text()).length).toBe(69990);
    const rSliceEnd = await callMw(mwBig, 'http://localhost/big.bin', { headers: { range: 'bytes=0-69989' } });
    expect(rSliceEnd!.status).toBe(206);
    expect((await rSliceEnd!.text()).length).toBe(69990);
    expect(calls.some((c) => c === 'full:70000')).toBe(true);
    expect(calls.some((c) => c === 'slice:10:70000')).toBe(true);
    expect(calls.some((c) => c === 'slice:0:69990')).toBe(true);
  });

  it('covers Range digit regex, start===fileSize, empty content-type, and query-less pathStart', async () => {
    const dir = makeTempDir('bare-static-r2-range-');
    writeFileSync(join(dir, 'ten.txt'), '0123456789');
    writeFileSync(join(dir, 'index.html'), '<h1>HI</h1>');

    const mw = staticFile(dir, { cacheMetadata: false });
    // Non-digit integer expression (Number('1e1') === 10) must still return 416 via validDigits
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=0-1e1' } }))!.status).toBe(416);
    // Open-ended start === fileSize must return 416 (tests >= vs >)
    expect((await callMw(mw, 'http://localhost/ten.txt', { headers: { range: 'bytes=10-' } }))!.status).toBe(416);
    // Query directly after host with no path slash
    const rHostQ = await callMw(mw, 'http://localhost?foo=bar');
    expect(rHostQ!.status).toBe(200);
    expect(await rHostQ!.text()).toBe('<h1>HI</h1>');

    // Empty content-type on Range omits content-type header
    setRuntime({
      ...baseRuntime,
      openFile(path: string) {
        return { ...baseRuntime.openFile(path), type: '' };
      }
    });
    writeFileSync(join(dir, 'noext'), '0123456789');
    const mwEmptyType = staticFile(dir, { cacheMetadata: false });
    const rNoCt = await callMw(mwEmptyType, 'http://localhost/noext', { headers: { range: 'bytes=0-2' } });
    expect(rNoCt!.status).toBe(206);
    expect(rNoCt!.headers.get('content-type')).toBeNull();
  });

  it.skipIf(isWin)('covers openVariant directly and 70KB metaCache symlink revalidation', async () => {
    const dir = makeTempDir('bare-static-r2-ov-');
    const root = join(dir, 'root');
    const outside = join(dir, 'outside');
    mkdirSync(join(root, 'sub'), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const origTime = 1700000000;
    const bigOrig = join(root, 'sub', 'index.html');
    const bigContent = 'Z'.repeat(100_000);
    writeFileSync(bigOrig, bigContent);
    setMtimeSeconds(bigOrig, origTime);

    // Large escaping .br symlink (>64KB on bun) exercises isInside in openVariant without openInside catching it
    const outBigBr = join(outside, 'index.html.br');
    writeFileSync(outBigBr, 'E'.repeat(70_000));
    setMtimeSeconds(outBigBr, origTime + 10);
    symlinkSync(outBigBr, bigOrig + '.br');

    setRuntime({ ...baseRuntime, name: 'bun' });
    const mwOv = staticFile(root, { precompressed: true, cacheMetadata: false });
    const rEscBig = await callMw(mwOv, 'http://localhost/sub/', { headers: { 'accept-encoding': 'br' } });
    expect(rEscBig!.status).toBe(200);
    expect(rEscBig!.headers.get('content-encoding')).toBeNull();
    expect((await rEscBig!.text()).length).toBe(100_000);

    // identity ahead of br on directory index.html hits openVariant line 81 directly
    rmSync(bigOrig + '.br');
    writeFileSync(bigOrig + '.br', 'SMALL-BR');
    setMtimeSeconds(bigOrig + '.br', origTime + 10);
    const rIdOv = await callMw(mwOv, 'http://localhost/sub/', { headers: { 'accept-encoding': 'identity;q=1, br;q=0.5' } });
    expect(rIdOv!.status).toBe(200);
    expect(rIdOv!.headers.get('content-encoding')).toBeNull();

    // Exact same size, 0-byte, and valid .br via openVariant (on /sub/ which bypasses openVariantFirst)
    writeFileSync(bigOrig + '.br', '');
    setMtimeSeconds(bigOrig + '.br', origTime + 10);
    const rZeroOv = await callMw(mwOv, 'http://localhost/sub/', { headers: { 'accept-encoding': 'br' } });
    expect(rZeroOv!.headers.get('content-encoding')).toBeNull();

    writeFileSync(bigOrig + '.br', bigContent);
    setMtimeSeconds(bigOrig + '.br', origTime + 10);
    const rSameOv = await callMw(mwOv, 'http://localhost/sub/', { headers: { 'accept-encoding': 'br' } });
    expect(rSameOv!.headers.get('content-encoding')).toBeNull();

    writeFileSync(bigOrig + '.br', 'GOOD-BR');
    setMtimeSeconds(bigOrig + '.br', origTime + 10);
    const rGoodOv = await callMw(mwOv, 'http://localhost/sub/', { headers: { 'accept-encoding': 'br' } });
    expect(rGoodOv!.headers.get('content-encoding')).toBe('br');
    expect(await rGoodOv!.text()).toBe('GOOD-BR');

    // Older .br is rejected by openVariant
    setMtimeSeconds(bigOrig + '.br', origTime - 10);
    const rOldOv = await callMw(mwOv, 'http://localhost/sub/', { headers: { 'accept-encoding': 'br' } });
    expect(rOldOv!.headers.get('content-encoding')).toBeNull();

    // 70KB symlink targets force metaCache (openPlain skips >64KB on bun), killing lines 305 & 309
    const t1 = join(root, 't1.bin');
    const t2 = join(root, 't2.bin');
    const outBig = join(outside, 'secret.bin');
    writeFileSync(t1, '1'.repeat(70_000));
    writeFileSync(t2, '2'.repeat(70_000));
    writeFileSync(outBig, 'S'.repeat(70_000));
    const symBig = join(root, 'symbig.bin');
    symlinkSync(t1, symBig);

    const mwCache = staticFile(root, { cacheMetadata: { maxEntries: 10, ttlMs: 30_000 } });
    expect((await (await callMw(mwCache, 'http://localhost/symbig.bin'))!.text()).startsWith('1')).toBe(true);

    // Retarget inside root -> must invalidate cache and serve t2
    rmSync(symBig);
    symlinkSync(t2, symBig);
    expect((await (await callMw(mwCache, 'http://localhost/symbig.bin'))!.text()).startsWith('2')).toBe(true);

    // Retarget outside root -> must return 403
    rmSync(symBig);
    symlinkSync(outBig, symBig);
    expect((await callMw(mwCache, 'http://localhost/symbig.bin'))!.status).toBe(403);

    // Direct request to escaping 70KB symlink (resolveSafeFile line 354) -> 403
    const escDirect = join(root, 'escdirect.bin');
    symlinkSync(outBig, escDirect);
    expect((await callMw(mwCache, 'http://localhost/escdirect.bin'))!.status).toBe(403);

    // File replaced by directory while in metaCache (line 313 & line 315)
    writeFileSync(join(root, 'index.html'), '<h1>SPA-INDEX</h1>');
    const mwSpaCache = staticFile(root, { cacheMetadata: { maxEntries: 10, ttlMs: 30_000 }, spa: true });
    const dirSwap = join(root, 'dirswap.bin');
    writeFileSync(dirSwap, 'D'.repeat(70_000));
    expect((await callMw(mwSpaCache, 'http://localhost/dirswap.bin'))!.status).toBe(200);
    rmSync(dirSwap);
    mkdirSync(dirSwap);
    expect((await callMw(mwSpaCache, 'http://localhost/dirswap.bin', { fallback: false }))!.status).toBe(404);
    const spaAfterDirSwap = await callMw(mwSpaCache, 'http://localhost/dirswap.bin', { fallback: true });
    expect(spaAfterDirSwap!.status).toBe(200);
    expect(await spaAfterDirSwap!.text()).toBe('<h1>SPA-INDEX</h1>');
  });

  it('covers variantFor, query stripping, escape 403, .html precedence, and EACCES rethrow', async () => {
    const dir = makeTempDir('bare-static-r3-');
    const realRoot = join(dir, 'realRoot');
    mkdirSync(realRoot, { recursive: true });
    writeFileSync(join(realRoot, 'ten.txt'), '0123456789');
    writeFileSync(join(realRoot, 'empty.txt'), '');
    writeFileSync(join(realRoot, 'index.html'), '<h1>ROOT</h1>');
    writeFileSync(join(realRoot, 'plain.txt'), 'TXT');
    writeFileSync(join(realRoot, 'plain.txt.html'), 'HTML');

    // Line 155 (&& -> ||): precompressed: false must not invoke undefined negotiate()
    const mwNoPre = staticFile(realRoot, { precompressed: false, cacheMetadata: false });
    const rNoPre = await callMw(mwNoPre, 'http://localhost/ten.txt', { headers: { 'accept-encoding': 'br' } });
    expect(rNoPre!.status).toBe(200);
    expect(await rNoPre!.text()).toBe('0123456789');

    // Line 155 (> -> >=): fresh precompressed middleware must not read accept-encoding for a 0-byte file
    const mwPreZero = staticFile(realRoot, { precompressed: true, cacheMetadata: false });
    const seenHeaders: string[] = [];
    const ctxZero: any = {
      req: {
        method: 'GET',
        url: 'http://localhost/empty.txt',
        headers: {
          get(k: string) {
            seenHeaders.push(k.toLowerCase());
            return k.toLowerCase() === 'accept-encoding' ? 'br' : null;
          }
        }
      },
      _isStaticFallback: false,
      status: (c: number) => ({ send: (b: string) => new Response(b, { status: c }) })
    };
    const rZero = await mwPreZero(ctxZero, () => new Response('404', { status: 404 }));
    expect(rZero.status).toBe(200);
    expect(seenHeaders.includes('accept-encoding')).toBe(false);

    // Line 226: query string stripped cleanly from requested path
    const rQuery = await callMw(mwNoPre, 'http://localhost/ten.txt?v=1');
    expect(rQuery!.status).toBe(200);
    expect(await rQuery!.text()).toBe('0123456789');

    // Line 256: path escaping rootDir returns 403
    expect((await callMw(mwNoPre, 'http://localhost/../outside/secret.txt'))!.status).toBe(403);

    // Line 368: exact file wins over file.html on fresh middleware before knownRealRoot is warmed
    const mwPlain = staticFile(realRoot, { cacheMetadata: false });
    const rPlain = await callMw(mwPlain, 'http://localhost/plain.txt');
    expect(rPlain!.status).toBe(200);
    expect(await rPlain!.text()).toBe('TXT');

    // Line 183: spaFallback path escaping symlinked rootDir is rejected even when realpath lands in realRoot
    if (!isWin) {
      const linkRoot = join(dir, 'linkRoot');
      symlinkSync(realRoot, linkRoot);
      const mwLinkFb = staticFile(linkRoot, { spa: true, spaFallback: '../realRoot/index.html', cacheMetadata: false });
      expect((await callMw(mwLinkFb, 'http://localhost/missing', { fallback: true }))!.status).toBe(404);
    }

    // Line 414: non-ENOENT/ENOTDIR/ENXIO error (EACCES) from openInside must be rethrown
    if (!isWin && process.getuid?.() !== 0) {
      const unreadable = join(realRoot, 'unreadable.txt');
      writeFileSync(unreadable, 'nope');
      chmodSync(unreadable, 0o000);
      try {
        await expect(callMw(mwNoPre, 'http://localhost/unreadable.txt')).rejects.toThrow();
      } finally {
        chmodSync(unreadable, 0o644);
      }
    }
  });

  it.skipIf(isWin)('covers open-inside non-/proc fallback in isolated freebsd subprocess', () => {
    if (!isRealBun) return;
    const dir = makeTempDir('bare-open-noproc-');
    const root = join(dir, 'root');
    mkdirSync(root, { recursive: true });
    const small = join(root, 'small.txt');
    writeFileSync(small, 'hello-noproc');

    const openInsideUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'utils', 'open-inside.ts')).href;
    const script = [
      `Object.defineProperty(process, 'platform', { value: 'freebsd', configurable: true });`,
      `const { openPlain, openInside } = await import(${JSON.stringify(openInsideUrl)});`,
      `const p = openPlain(${JSON.stringify(small)}, ${JSON.stringify(root)});`,
      `if (p !== null) process.exit(2);`,
      `const o = openInside(${JSON.stringify(small)}, ${JSON.stringify(root)});`,
      `if (!o) process.exit(3);`,
      `const txt = o.body(${JSON.stringify(small)}, 0, 12).toString();`,
      `process.exit(txt === 'hello-noproc' ? 0 : 4);`
    ].join('\n');
    const out = spawnSync(process.execPath, ['-e', script], { timeout: 5000, encoding: 'utf8' });
    expect(out.error).toBeUndefined();
    expect(out.status).toBe(0);
  });
});
