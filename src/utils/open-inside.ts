import {
  closeSync, constants, createReadStream, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, type Stats
} from 'node:fs';
import { sep } from 'node:path';
import { runtime, type RuntimeFileHandle } from '../runtime';
import { lazyFileStream } from '../runtime/file-stream';

// macOS refuses a symlink anywhere in the path with O_NOFOLLOW_ANY; elsewhere only the last part can be refused.
// O_NONBLOCK: opening a named pipe must not wait for a writer.
const OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) |
  (process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0));

/** Files up to this size are read at once; a stream costs far more */
const READ_AT_ONCE_BYTES = 64 * 1024;

/**
 * Whether to send a file of this size from its open descriptor. Bun is about twice as fast with its own
 * `Bun.file()` for a large file, and keeps `Content-Length`.
 */
export const canSendOpened = (size: number): boolean => runtime.name !== 'bun' || size <= READ_AT_ONCE_BYTES;

const isInside = (path: string, realRoot: string): boolean =>
  path === realRoot || path.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);

const openedInside = (fd: number, st: Stats, realFile: string, realRoot: string): boolean => {
  if (process.platform === 'linux' || process.platform === 'android') {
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
  /** Bytes `start` to `end` (exclusive). Closes the file, now or when the stream ends. */
  body(handle: RuntimeFileHandle, start: number, end: number): any;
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

/**
 * Opens a path that `realpath()` returned and checks the file that was opened, not the name: between a check
 * of the name and the opening, the file or a folder above it can be replaced with a symlink that leaves the root.
 * Returns `null` when the opened file is outside `realRoot`.
 */
export const openInside = (realFile: string, realRoot: string): OpenedFile | null => {
  const found = openChecked(realFile, realRoot);
  if (!found) return null;
  const { fd, st } = found;
  return {
    st,
    close: () => closeSync(fd),
    body(handle, start, end) {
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
  };
};
