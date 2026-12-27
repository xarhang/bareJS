import {
  closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readdirSync, readlinkSync, readSync, realpathSync, statSync, type Stats
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import { runtime } from '../runtime';
import { lazyFileStream } from '../runtime/file-stream';

// macOS refuses a symlink anywhere in the path with O_NOFOLLOW_ANY; elsewhere only the last part can be refused.
// O_NONBLOCK: opening a named pipe must not wait for a writer.
const OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) |
  (process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0));

const HAS_PROC = process.platform === 'linux' || process.platform === 'android';

/** Files up to this size are read at once; a stream costs far more */
const READ_AT_ONCE_BYTES = 64 * 1024;

/**
 * Whether to send a file of this size from its open descriptor. Bun is about twice as fast with its own
 * `Bun.file()` for a large file, and keeps `Content-Length`.
 */
export const canSendOpened = (size: number): boolean => runtime.name !== 'bun' || size <= READ_AT_ONCE_BYTES;

export const isInside = (path: string, realRoot: string): boolean =>
  path === realRoot || path.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);

/**
 * True when each part of `asked`, a path below `realRoot`, is the name on the disk. macOS and Windows also find
 * `/ADMIN/a.txt`, and Windows `/ENV~1` and `/admin::$INDEX_ALLOCATION/a.txt`: checks of the path in the request,
 * such as a login for `/admin/*`, would not see that these are the same files. Linux only finds the name itself.
 */
export const isExactName = (asked: string, realFile: string, realRoot: string): boolean => {
  if (process.platform === 'linux' || realFile === join(realRoot, asked)) return true;
  try {
    let folder = realRoot;
    for (const name of asked.split(sep)) {
      if (!name) continue;
      const path = join(folder, name);
      // The real path of a symlink has the name of its target
      const isThere = lstatSync(path).isSymbolicLink() ? readdirSync(folder).includes(name) : basename(realpathSync.native(path)) === name;
      if (!isThere) return false;
      folder = path;
    }
    return true;
  } catch {
    return false;
  }
};

const openedInside = (fd: number, st: Stats, realFile: string, realRoot: string): boolean => {
  if (HAS_PROC) {
    try {
      return isInside(readlinkSync(`/proc/self/fd/${fd}`), realRoot);
    } catch {} // No /proc, or Deno without permission to read it
  }
  try {
    // By name, a swap there and back between two calls goes unseen: only repeating makes that improbable
    for (let i = 0; i < 6; i++) {
      const now = lstatSync(realFile);
      if (now.ino !== st.ino || now.dev !== st.dev || realpathSync.native(realFile) !== realFile) return false;
    }
    return true;
  } catch {
    return false;
  }
};

/** An open file. Call `close()` when `body()` was not called. */
export interface OpenedFile {
  readonly st: Stats;
  /** Bytes `start` to `end` (exclusive). Closes the file, now or when the stream ends. `path` is its real path. */
  body(path: string, start: number, end: number): any;
  close(): void;
}

/** The descriptor and the facts of a file inside `realRoot`, or `null` when the opened file is outside. */
const openChecked = (realFile: string, realRoot: string): { fd: number; st: Stats } | null => {
  let fd: number;
  try {
    fd = openSync(realFile, OPEN_FLAGS);
  } catch (err: any) {
    if (err?.code === 'ELOOP') return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (openedInside(fd, st, realFile, realRoot)) return { fd, st };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  closeSync(fd);
  return null;
};

/** `false` once `/proc` could not be read: not mounted, or Deno without permission. */
let canReadProc = HAS_PROC;

/**
 * Opens a file by the path in the request. The system then tells where the opened file is, symlinks included, so the path
 * does not have to be resolved before. `null` for all that needs a closer look, such as a file outside `realRoot` or a
 * system that cannot tell.
 */
export const openPlain = (path: string, realRoot: string): (OpenedFile & { realFile: string }) | null => {
  if (!canReadProc) return null;
  try {
    // First, because opening a named pipe or a device has effects
    const found = statSync(path);
    return found.isFile() && canSendOpened(Number(found.size)) ? openFound(path, realRoot, 0) : null;
  } catch {
    return null;
  }
};

/** Opens what `stat()` or `lstat()` has found to be a file. */
const openFound = (path: string, realRoot: string, flags: number): (OpenedFile & { realFile: string }) | null => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | flags);
  } catch {
    return null;
  }
  let result: (OpenedFile & { realFile: string }) | null = null;
  try {
    const st = fstatSync(fd);
    let realFile = '';
    try {
      realFile = readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      canReadProc = false;
    }
    // The name of a deleted file has a note behind it
    if (isInside(realFile, realRoot) && st.isFile() && Number(st.nlink) > 0 && canSendOpened(Number(st.size))) {
      result = { ...openedFile(fd, st, realFile, realRoot), realFile };
    }
  } catch {
    // The usual way finds the same error, and has the answer for it
  } finally {
    if (!result) closeSync(fd);
  }
  return result;
};

/** What `lstat()` says, without following a symlink; `undefined` when nothing is there. */
export const lookAt = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false });

/**
 * Opens a file that `lookAt()` has found, unless a symlink took its place. Its folder is then the real folder of all that
 * `lookAt()` finds next to it. `null` as for `openPlain()`.
 */
export const openSibling = (path: string, realRoot: string): (OpenedFile & { realFile: string }) | null =>
  canReadProc ? openFound(path, realRoot, constants.O_NOFOLLOW) : null;

/**
 * Opens a path that `realpath()` returned and checks the file that was opened, not the name: between a check
 * of the name and the opening, the file or a folder above it can be replaced with a symlink that leaves the root.
 * Returns `null` when the opened file is outside `realRoot`.
 */
export const openInside = (realFile: string, realRoot: string): OpenedFile | null => {
  const found = openChecked(realFile, realRoot);
  if (!found) return null;
  return openedFile(found.fd, found.st, realFile, realRoot);
};

const openedFile = (fd: number, st: Stats, realFile: string, realRoot: string): OpenedFile => ({
  st,
  close: () => closeSync(fd),
  body(path, start, end) {
    const length = end - start;
    if (length <= READ_AT_ONCE_BYTES) {
      try {
        const data = Buffer.allocUnsafeSlow(length);
        let filled = 0;
        while (filled < length) {
          const n = readSync(fd, data, filled, length - filled, start + filled);
          if (n === 0) throw new Error('[BareJS] The file became shorter while it was read');
          filled += n;
        }
        return data;
      } finally {
        closeSync(fd);
      }
    }
    if (!canSendOpened(length)) {
      closeSync(fd);
      const handle = runtime.openFile(path);
      return start === 0 && end === Number(st.size) ? handle.full(end) : handle.slice(start, end);
    }
    // Opened again at the first read, so that a response that is never sent keeps nothing open
    closeSync(fd);
    return lazyFileStream(() => {
      const again = openChecked(realFile, realRoot);
      const now = again?.st;
      if (now && now.ino === st.ino && now.dev === st.dev && now.size === st.size && now.mtimeMs === st.mtimeMs) {
        return createReadStream('', { fd: again.fd, start, end: end - 1 });
      }
      if (again) closeSync(again.fd);
      throw new Error('[BareJS] The file changed before it was sent');
    });
  }
});
