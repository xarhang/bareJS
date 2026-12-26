import { resolve, sep } from 'node:path';
import { existsSync, realpathSync, statSync, type Stats } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { runtime } from '../runtime';
import { isProdEnv } from '../core/env';
import { requestOf } from '../core/head-request';
import { LazyContext, LazyReply } from '../core/lazy-request';
import { canSendOpened, openInside, openPlain, type OpenedFile } from './open-inside';

/** Configuration and type contract for `StaticMetadataCacheOptions`. */
export interface StaticMetadataCacheOptions {
  /** Maximum cached file metadata entries (default: 1000) */
  maxEntries?: number;
  /** Cache TTL in milliseconds (default: 30_000) */
  ttlMs?: number;
}

/** Configuration and type contract for `StaticOptions`. */
export interface StaticOptions {
  maxAge?: number;
  etag?: boolean;
  /** Optional LRU metadata cache for realpath, stat, and ETag to avoid repeated syscalls */
  cacheMetadata?: boolean | StaticMetadataCacheOptions;
  /** Enable Single Page Application fallback to index.html for unmatched GET/HEAD routes */
  spa?: boolean;
  /** Custom fallback file relative to root when spa is true (default: 'index.html') */
  spaFallback?: string;
}

interface StaticMetaEntry {
  sourcePath: string;
  realFile: string;
  fileSize: number;
  mtimeMs: number;
  etag: string;
  expiresAt: number;
}

// `%2F`, `%5C` and the escapes of A-Z a-z 0-9 - . _ ~, which no client has a reason to send
const DISGUISED_ESCAPE_RE = /%(?:2[def]|3\d|4[1-9a-f]|5[0-9acf]|6[1-9a-f]|7[0-9ae])/i;
const ODD_SEGMENT_RE = /[\\/]{2}|(?:^|[\\/])\.\.?(?:[\\/]|$)/;

/** BareJS exported `staticFile`. */
export const staticFile = (
  root: string = 'public',
  options: StaticOptions = {}
): ((ctx: any, next?: any) => Promise<any>) => {
  const rootDir = resolve(process.cwd(), root);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep;
  let realRootPromise: Promise<string> | null = null;
  /** What `getRealRoot()` gave. */
  let knownRealRoot: string | undefined;
  const maxAge = options.maxAge ?? 3600;
  const enableEtag = options.etag !== false;

  const cacheOpt = options.cacheMetadata !== undefined
    ? options.cacheMetadata
    : isProdEnv();
  const useCache = Boolean(cacheOpt);
  const cacheMax = typeof cacheOpt === 'object' ? (cacheOpt.maxEntries ?? 1000) : 1000;
  const cacheTtl = typeof cacheOpt === 'object' ? (cacheOpt.ttlMs ?? 30_000) : 30_000;
  const metaCache = useCache ? new Map<string, StaticMetaEntry>() : null;

  const getRealRoot = (): Promise<string> => {
    if (!realRootPromise) {
      realRootPromise = realpath(rootDir).then((path) => (knownRealRoot = path), (err) => {
        realRootPromise = null;
        throw err;
      });
    }
    return realRootPromise;
  };

  const serveSpaFallback = async (next: any, method: string): Promise<Response | undefined> => {
    const downstream = await next?.();
    if (downstream instanceof Response && downstream.status !== 404) return downstream;
    if (!options.spa) return downstream;
    const fallbackName = (options.spaFallback ?? 'index.html').replace(/^\/+/, '');
    const fallbackPath = resolve(rootDir, fallbackName);
    if (fallbackPath !== rootDir && !fallbackPath.startsWith(rootPrefix)) return downstream;
    try {
      const [realRoot, resolvedFallback] = await Promise.all([
        getRealRoot(),
        realpath(fallbackPath)
      ]);
      const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
      if (resolvedFallback !== realRoot && !resolvedFallback.startsWith(realPrefix)) return downstream;
      const opened = openInside(resolvedFallback, realRoot);
      if (!opened) return downstream;
      const sz = Number(opened.st.size);
      const sendBody = method !== 'HEAD' && sz > 0;
      if (!sendBody || !opened.st.isFile()) opened.close();
      if (!opened.st.isFile()) return downstream;
      const file = runtime.openFile(resolvedFallback);
      return new Response(sendBody ? opened.body(file, 0, sz) : (method === 'HEAD' ? null : ''), {
        headers: {
          'Content-Type': file.type || 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache'
        }
      });
    } catch {
      return downstream;
    }
  };

  const mw = async (ctx: any, next: any) => {
    const req = requestOf(ctx);
    const method = req.method;
    if (method !== 'GET' && method !== 'HEAD') return next?.();

    const rawUrl: string = req.url;
    const pathStart = rawUrl.indexOf('/', 8);
    const queryStart = pathStart === -1 ? -1 : rawUrl.indexOf('?', pathStart);
    const rawPath = pathStart === -1
      ? ''
      : (queryStart === -1 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, queryStart));

    let decodedPath: string;
    if (rawPath.indexOf('%') !== -1) {
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        return ctx.status(400).send('Bad Request');
      }
    } else {
      decodedPath = rawPath;
    }

    if (decodedPath.includes('\0')) {
      return ctx.status(400).send('Bad Request');
    }

    // Dotfiles (.env, .git, ...) are treated as missing; /.well-known is public by definition (RFC 8615)
    if (decodedPath.split(/[\\/]/).some((seg) => seg.charCodeAt(0) === 46 && seg !== '.well-known' && seg !== '.' && seg !== '..')) {
      return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
    }

    const relativePath = decodedPath.replace(/^\/+/, '');
    const filePath = resolve(rootDir, relativePath);

    if (filePath !== rootDir && !filePath.startsWith(rootPrefix)) {
      return ctx.status(403).send('Forbidden');
    }

    // Routes and middleware match the raw path. Another spelling of it (`/%61dmin/x`, `/a/..%2Fadmin/x`,
    // `//admin/x`) would skip their auth checks and still name the same file, so it is treated as missing.
    // The existence check saves requests for other routes three trips through the async file system queue.
    if (
      DISGUISED_ESCAPE_RE.test(rawPath) || ODD_SEGMENT_RE.test(decodedPath) ||
      (!existsSync(filePath) && (filePath.endsWith('.html') || !existsSync(`${filePath}.html`)))
    ) {
      return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
    }

    let realFile = filePath;
    let fileSize = 0;
    let mtimeMs = 0;
    let etag = '';
    let opened: OpenedFile | null = null;

    // Before the first file, `knownRealRoot` is not there yet
    const plain = knownRealRoot !== undefined ? openPlain(filePath, knownRealRoot) : null;
    if (plain) {
      opened = plain;
      realFile = plain.realFile;
      fileSize = Number(plain.st.size);
      mtimeMs = Math.floor(Number(plain.st.mtimeMs));
      etag = enableEtag ? `W/"${fileSize.toString(16)}-${mtimeMs.toString(16)}"` : '';
    }

    const cached = plain ? undefined : metaCache?.get(filePath);
    let cacheValidated = plain !== null;
    if (cached && Date.now() < cached.expiresAt) {
      try {
        // Every cache hit is still checked for symlink changes. For a file whose path was just
        // resolved, that takes microseconds here but tens of them through the async thread pool.
        const realRoot = await getRealRoot();
        const liveReal = realpathSync.native(cached.sourcePath);
        const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
        if (liveReal !== realRoot && !liveReal.startsWith(realPrefix)) {
          metaCache!.delete(filePath);
          return ctx.status(403).send('Forbidden');
        }
        if (liveReal !== cached.realFile) {
          metaCache!.delete(filePath);
        } else {
          const st = statSync(liveReal);
          if (!st.isFile()) {
            metaCache!.delete(filePath);
            return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
          }
          const liveSize = Number(st.size);
          const liveMtime = Math.floor(Number(st.mtimeMs));
          metaCache!.delete(filePath);
          if (liveSize !== cached.fileSize || liveMtime !== cached.mtimeMs) {
            realFile = liveReal;
            fileSize = liveSize;
            mtimeMs = liveMtime;
            etag = enableEtag ? `W/"${fileSize.toString(16)}-${mtimeMs.toString(16)}"` : '';
            metaCache!.set(filePath, {
              sourcePath: cached.sourcePath,
              realFile,
              fileSize,
              mtimeMs,
              etag,
              expiresAt: Date.now() + cacheTtl
            });
          } else {
            metaCache!.set(filePath, cached);
            realFile = cached.realFile;
            fileSize = cached.fileSize;
            mtimeMs = cached.mtimeMs;
            etag = cached.etag;
          }
          cacheValidated = true;
        }
      } catch {
        metaCache!.delete(filePath);
      }
    }
    if (!cacheValidated) {
      try {
        const realRoot = await getRealRoot();
        const realPrefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
        const resolveSafeFile = async (candidate: string): Promise<{ sourcePath: string; resolved: string; st: Stats } | null> => {
          try {
            const r = realpathSync.native(candidate);
            if (r !== realRoot && !r.startsWith(realPrefix)) return null;
            const s = statSync(r);
            return { sourcePath: candidate, resolved: r, st: s };
          } catch {
            return null;
          }
        };

        let found = await resolveSafeFile(filePath);
        if (found && found.st.isDirectory()) {
          // Serve directory index.html if present (e.g. GET / or GET /docs/)
          const idxFile = await resolveSafeFile(resolve(filePath, 'index.html'));
          found = idxFile && idxFile.st.isFile() ? idxFile : null;
        } else if (!found && !filePath.endsWith('.html')) {
          // Clean URL fallback for SSG output (e.g. GET /docs/intro -> docs/intro.html)
          const htmlFile = await resolveSafeFile(`${filePath}.html`);
          if (htmlFile && htmlFile.st.isFile()) found = htmlFile;
        }

        if (!found || !found.st.isFile()) {
          // Re-check symlink escape explicitly so traversal returns 403
          try {
            const rawReal = await realpath(filePath);
            if (rawReal !== realRoot && !rawReal.startsWith(realPrefix)) {
              return ctx.status(403).send('Forbidden');
            }
          } catch {}
          return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
        }

        realFile = found.resolved;
        fileSize = Number(found.st.size);
        mtimeMs = Math.floor(Number(found.st.mtimeMs));
        etag = enableEtag ? `W/"${fileSize.toString(16)}-${mtimeMs.toString(16)}"` : '';

        if (metaCache) {
          if (metaCache.size >= cacheMax) {
            const oldest = metaCache.keys().next().value;
            if (oldest !== undefined) metaCache.delete(oldest);
          }
          metaCache.set(filePath, {
            sourcePath: found.sourcePath,
            realFile,
            fileSize,
            mtimeMs,
            etag,
            expiresAt: Date.now() + cacheTtl
          });
        }
      } catch {
        return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
      }
    }

    const openFirst = !plain && canSendOpened(fileSize);
    try {
      if (openFirst) opened = openInside(realFile, await getRealRoot());
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' && err?.code !== 'ENXIO') throw err;
      metaCache?.delete(filePath);
      return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
    }
    if (openFirst && !opened) {
      metaCache?.delete(filePath);
      return ctx.status(403).send('Forbidden');
    }
    let bodyTaken = false;
    try {
      if (opened) {
        if (!opened.st.isFile()) {
          metaCache?.delete(filePath);
          return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, method) : next?.();
        }
        const openedMtime = Math.floor(Number(opened.st.mtimeMs));
        if (Number(opened.st.size) !== fileSize || openedMtime !== mtimeMs) {
          // Replaced since the check above
          metaCache?.delete(filePath);
          fileSize = Number(opened.st.size);
          mtimeMs = openedMtime;
          etag = enableEtag ? `W/"${fileSize.toString(16)}-${mtimeMs.toString(16)}"` : '';
        }
      }
      const file = runtime.openFile(realFile);
      const takeBody = (start: number, end: number): any => {
        if (!opened) return start === 0 && end === fileSize ? file.full(end) : file.slice(start, end);
        bodyTaken = true;
        return opened.body(file, start, end);
      };

      const headers: Record<string, string> = {
        'cache-control': `public, max-age=${maxAge}`,
        'accept-ranges': 'bytes'
      };

      const reply = (status: number, body: any, length: number): Response => {
        const light = ctx instanceof LazyContext && body instanceof Uint8Array ? LazyReply.withLength(body, status, headers) : undefined;
        if (light) return light;
        headers['content-length'] = String(length);
        return new Response(body, { status, headers });
      };

      if (enableEtag) {
        headers['etag'] = etag;
        const ifNoneMatch = req.headers?.get?.('if-none-match')?.trim();
        if (ifNoneMatch) {
          const stripWeak = (t: string): string => (t.startsWith('W/') ? t.slice(2) : t);
          const target = stripWeak(etag);
          const matched =
            ifNoneMatch === '*' ||
            ifNoneMatch.split(',').some((t: string) => stripWeak(t.trim()) === target);
          if (matched) {
            return new Response(null, { status: 304, headers });
          }
        }
      }

      const rangeHeader = req.headers?.get?.('range');
      // Ignore Range (send the full 200) for multi-range requests, and whenever If-Range is present: the
      // validators here are weak, and RFC 9110 §13.1.5 requires a strong match before sending a partial body.
      if (
        rangeHeader && rangeHeader.startsWith('bytes=') && fileSize > 0 &&
        rangeHeader.indexOf(',') === -1 && !req.headers.get('if-range')
      ) {
        const rangeSpec = rangeHeader.slice(6);
        const parts = rangeSpec.split('-');
        if (parts.length !== 2) {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'content-range': `bytes */${fileSize}` }
          });
        }
        const [startStr, endStr] = parts as [string, string];
        const validDigits = /^\d+$/;
        if ((!startStr && !endStr) || (startStr && !validDigits.test(startStr)) || (endStr && !validDigits.test(endStr))) {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'content-range': `bytes */${fileSize}` }
          });
        }
        let start = startStr ? Number(startStr) : 0;
        let end = endStr ? Math.min(Number(endStr), fileSize - 1) : fileSize - 1;
        if (!startStr && endStr) {
          const suffixLen = Number(endStr);
          if (suffixLen === 0) {
            return new Response(null, {
              status: 416,
              headers: { ...headers, 'content-range': `bytes */${fileSize}` }
            });
          }
          start = Math.max(0, fileSize - suffixLen);
          end = fileSize - 1;
        }
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= fileSize || start > end) {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'content-range': `bytes */${fileSize}` }
          });
        }
        headers['content-range'] = `bytes ${start}-${end}/${fileSize}`;
        if (file.type) headers['content-type'] = file.type;
        return reply(206, method === 'HEAD' ? null : takeBody(start, end + 1), end - start + 1);
      }

      if (file.type) headers['content-type'] = file.type;
      return reply(200, method === 'HEAD' ? null : (fileSize === 0 ? '' : takeBody(0, fileSize)), fileSize);
    } finally {
      if (opened && !bodyTaken) opened.close();
    }
  };
  (mw as any).__isStatic = true;
  return mw;
};