import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { runtime } from '../runtime';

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
  /** HTTP status code (default: 200) */
  status?: number;
}

const sanitizeHeaderVal = (v: string): string => v.replace(/[\r\n]+/g, '');

/**
 * Ergonomic 1-liner file response helper:
 *   `app.get('/logo', () => file('public/logo.png'))`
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
  if (options.root) {
    let decodedPath = filePath;
    if (decodedPath.includes('%')) {
      try {
        decodedPath = decodeURIComponent(decodedPath);
      } catch {
        return new Response('Bad Request', { status: 400 });
      }
      if (decodedPath.includes('\0')) {
        return new Response('Bad Request', { status: 400 });
      }
    }
    const rootAbs = resolve(options.root);
    let realRoot: string;
    try {
      realRoot = realpathSync(rootAbs);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    const cleanRel = decodedPath.replace(/^[/\\]+/, '');
    const candidate = resolve(realRoot, cleanRel);
    if (candidate !== realRoot && !candidate.startsWith(realRoot + sep)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (!existsSync(candidate)) {
      return new Response('Not Found', { status: 404 });
    }
    try {
      resolved = realpathSync(candidate);
    } catch {
      return new Response('Not Found', { status: 404 });
    }
    if (resolved !== realRoot && !resolved.startsWith(realRoot + sep)) {
      return new Response('Forbidden', { status: 403 });
    }
  } else {
    resolved = resolve(filePath);
    if (!existsSync(resolved)) {
      return new Response('Not Found', { status: 404 });
    }
  }

  let st;
  try {
    st = statSync(resolved);
  } catch {
    return new Response('Not Found', { status: 404 });
  }
  if (!st.isFile()) {
    return new Response('Not Found', { status: 404 });
  }

  const handle = runtime.openFile(resolved);
  const headers: Record<string, string> = {
    'content-type': sanitizeHeaderVal(options.type || handle.type || 'application/octet-stream'),
    'content-length': String(st.size)
  };
  if (options.cacheControl) {
    headers['cache-control'] = sanitizeHeaderVal(options.cacheControl);
  }
  if (options.download) {
    const rawName = typeof options.download === 'string' ? options.download : basename(resolved);
    const safeName = sanitizeHeaderVal(rawName).replace(/["\\]/g, '_');
    headers['content-disposition'] = `attachment; filename="${safeName}"`;
  }
  if (options.headers) {
    for (const [k, v] of Object.entries(options.headers)) {
      headers[k] = sanitizeHeaderVal(String(v));
    }
  }

  return new Response(handle.full(), {
    status: options.status ?? 200,
    headers
  });
};
