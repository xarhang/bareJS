import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { runtime, type RuntimeFileHandle } from '../runtime';
import { isExactName, openInside, type OpenedFile } from './open-inside';

/** Configuration and type contract for `FileResponseOptions`. */
export interface FileResponseOptions {
  /** Optional root directory jail — blocks path traversal and symlinks escaping `root` (403) */
  root?: string;
  /** Override Content-Type header */
  type?: string;
  /** Set Content-Disposition: attachment (pass `true` for basename or a custom filename) */
  download?: boolean | string;
  /** Optional Cache-Control header value */
  cacheControl?: string;
  /** Additional custom response headers */
  headers?: Record<string, string>;
  /** Optional HTTP status code (default: 200) */
  status?: number;
  /** Optional incoming Request (e.g. `ctx.req`) to enable HTTP Byte-Range (`206 Partial Content` / `416`) streaming */
  request?: Request;
}

const sanitizeHeaderVal = (v: string): string => v.replace(/[\r\n]+/g, '');
const encodeRFC5987 = (str: string): string =>
  encodeURIComponent(str).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const DIGITS_RE = /^\d+$/;

/**
 * Ergonomic 1-liner file response helper:
 *   `app.get('/logo', () => file('public/logo.png'))`
 *   `app.get('/video', (ctx) => file('media/clip.mp4', { request: ctx.req }))`
 *   `app.get('/dl/:name', (ctx) => file(ctx.params.name, { root: './uploads', download: true }))`
 *
 * Uses zero-copy `Bun.file` on Bun and streaming `fs.createReadStream` on Node.js.
 * Enforces null-byte rejection and optional `root` directory/symlink containment.
 */
export const file = (filePath: string, options: FileResponseOptions = {}): Response => {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    return new Response('Bad Request', { status: 400 });
  }

  let resolved: string;
  let opened: OpenedFile | null = null;
  if (options.root) {
    const rootAbs = resolve(options.root);
    let realRoot: string;
    try {
      // `.native`, because on Windows the other one keeps short names and the case of what it is given
      realRoot = realpathSync.native(rootAbs);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    const cleanRel = filePath.replace(/^[/\\]+/, '');
    const candidate = resolve(realRoot, cleanRel);
    if (candidate !== realRoot && !candidate.startsWith(realPrefix)) {
      return new Response('Forbidden', { status: 403 });
    }
    // `filePath` is used as given: `ctx.params` are already decoded, and decoding them again would undo
    // the caller's own checks (`%252eenv`). Dotfiles are treated as missing, as in `staticFile()`.
    if (
      cleanRel.split(/[\\/]/).some((seg) => seg.charCodeAt(0) === 46 && seg !== '.well-known' && seg !== '.' && seg !== '..') ||
      !existsSync(candidate)
    ) {
      return new Response('Not Found', { status: 404 });
    }
    try {
      resolved = realpathSync.native(candidate);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (resolved !== realRoot && !resolved.startsWith(realPrefix)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!isExactName(candidate.slice(realPrefix.length), resolved, realRoot)) return new Response('Not Found', { status: 404 });
    try {
      opened = openInside(resolved, realRoot);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (!opened) return new Response('Forbidden', { status: 403 });
  } else {
    resolved = resolve(filePath);
    if (!existsSync(resolved)) {
      return new Response('Not Found', { status: 404 });
    }
  }

  let bodyTaken = false;
  const takeBody = (start: number, end: number): any => {
    bodyTaken = true;
    return opened!.body(resolved, start, end);
  };
  let handle: RuntimeFileHandle;
  try {
    let st;
    try {
      st = opened ? opened.st : statSync(resolved);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (!st.isFile()) {
      return new Response('Not Found', { status: 404 });
    }

    handle = runtime.openFile(resolved);
    const headers: Record<string, string> = {
      'content-type': sanitizeHeaderVal(options.type || handle.type || 'application/octet-stream'),
      'accept-ranges': 'bytes',
      'content-length': String(st.size)
    };
    if (options.cacheControl) {
      headers['cache-control'] = sanitizeHeaderVal(options.cacheControl);
    }
    if (options.download) {
      // Encoding and decoding replaces half of a surrogate pair, which cannot be percent-encoded
      const rawName = new TextDecoder().decode(new TextEncoder().encode(sanitizeHeaderVal(
        typeof options.download === 'string' ? options.download : basename(resolved)
      )));
      const hasNonAscii = /[^\x20-\x7e]/.test(rawName);
      const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      headers['content-disposition'] = hasNonAscii
        ? `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeRFC5987(rawName)}`
        : `attachment; filename="${asciiName}"`;
    }
    if (options.headers) {
      for (const [k, v] of Object.entries(options.headers)) {
        const lower = k.toLowerCase();
        if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') continue;
        headers[lower] = sanitizeHeaderVal(String(v));
      }
    }

    const isHead = options.request?.method === 'HEAD';
    const rangeHeader = options.request?.headers?.get?.('range');
    const ifRange = options.request?.headers?.get?.('if-range');
    const method = options.request?.method ?? 'GET';
    // A part is only right for GET and HEAD, in place of a 200, and of the version that `If-Range` names. That needs a
    // strong ETag (RFC 9110, 13.1.5): the client would join the part with bytes of another version.
    if (
      rangeHeader && rangeHeader.startsWith('bytes=') && st.size > 0 &&
      (method === 'GET' || method === 'HEAD') &&
      (options.status === undefined || options.status === 200 || options.status === 206) &&
      (!ifRange || (ifRange.startsWith('"') && ifRange === headers.etag))
    ) {
      const spec = rangeHeader.slice(6).split(',')[0]!.trim();
      const dash = spec.indexOf('-');
      if (dash !== -1) {
        const startStr = spec.slice(0, dash).trim();
        const endStr = spec.slice(dash + 1).trim();
        if (
          (!startStr && !endStr) ||
          (startStr && !DIGITS_RE.test(startStr)) ||
          (endStr && !DIGITS_RE.test(endStr))
        ) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'content-range': `bytes */${st.size}` }
          });
        }
        let start: number;
        let end: number;
        if (startStr === '') {
          const suffix = Number(endStr);
          if (!Number.isSafeInteger(suffix) || suffix <= 0) {
            return new Response('Range Not Satisfiable', {
              status: 416,
              headers: { 'content-range': `bytes */${st.size}` }
            });
          }
          start = Math.max(0, st.size - suffix);
          end = st.size - 1;
        } else {
          start = Number(startStr);
          end = endStr === '' ? st.size - 1 : Math.min(Number(endStr), st.size - 1);
        }
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= st.size || start > end) {
          return new Response('Range Not Satisfiable', {
            status: 416,
            headers: { 'content-range': `bytes */${st.size}` }
          });
        }
        headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
        headers['content-length'] = String(end - start + 1);
        return new Response(isHead ? null : (opened ? takeBody(start, end + 1) : handle.slice(start, end + 1)), {
          status: 206,
          headers
        });
      }
    }

    return new Response(isHead ? null : (st.size === 0 ? '' : (opened ? takeBody(0, st.size) : handle.full())), {
      status: options.status ?? 200,
      headers
    });
  } finally {
    if (opened && !bodyTaken) opened.close();
  }
};
