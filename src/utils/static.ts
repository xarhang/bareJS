import { resolve, sep } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { runtime } from '../runtime';
import { isProdEnv } from '../core/env';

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

/** BareJS exported `staticFile`. */
export const staticFile = (
  root: string = 'public',
  options: StaticOptions = {}
): ((ctx: any, next?: any) => Promise<any>) => {
  const rootDir = resolve(process.cwd(), root);
  const rootPrefix = rootDir.endsWith(sep) ? rootDir : rootDir + sep;
  let realRootPromise: Promise<string> | null = null;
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
      realRootPromise = realpath(rootDir).catch((err) => {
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
      const st = await stat(resolvedFallback);
      if (st.isDirectory()) return downstream;
      const file = runtime.openFile(resolvedFallback);
      const sz = Number(st.size);
      return new Response(method === 'HEAD' ? null : (sz === 0 ? '' : file.full()), {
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
    const method = ctx.req.method;
    if (method !== 'GET' && method !== 'HEAD') return next?.();

    const rawUrl: string = ctx.req.url;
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

    let realFile = filePath;
    let fileSize = 0;
    let mtimeMs = 0;
    let etag = '';

    const cached = metaCache?.get(filePath);
    let cacheValidated = false;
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
        const resolveSafeFile = async (candidate: string): Promise<{ sourcePath: string; resolved: string; st: Awaited<ReturnType<typeof stat>> } | null> => {
          try {
            const r = await realpath(candidate);
            if (r !== realRoot && !r.startsWith(realPrefix)) return null;
            const s = await stat(r);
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

    const file = runtime.openFile(realFile);

    const headers: Record<string, string> = {
      'Cache-Control': `public, max-age=${maxAge}`,
      'Accept-Ranges': 'bytes'
    };

    if (enableEtag) {
      headers['ETag'] = etag;
      const ifNoneMatch = ctx.req.headers?.get?.('if-none-match')?.trim();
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

    const rangeHeader = ctx.req.headers?.get?.('range');
    // Ignore Range (send the full 200) for multi-range requests, and whenever If-Range is present: the
    // validators here are weak, and RFC 9110 §13.1.5 requires a strong match before sending a partial body.
    if (
      rangeHeader && rangeHeader.startsWith('bytes=') && fileSize > 0 &&
      rangeHeader.indexOf(',') === -1 && !ctx.req.headers.get('if-range')
    ) {
      const rangeSpec = rangeHeader.slice(6);
      const parts = rangeSpec.split('-');
      if (parts.length !== 2) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
        });
      }
      const [startStr, endStr] = parts as [string, string];
      const validDigits = /^\d+$/;
      if ((!startStr && !endStr) || (startStr && !validDigits.test(startStr)) || (endStr && !validDigits.test(endStr))) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
        });
      }
      let start = startStr ? Number(startStr) : 0;
      let end = endStr ? Math.min(Number(endStr), fileSize - 1) : fileSize - 1;
      if (!startStr && endStr) {
        const suffixLen = Number(endStr);
        if (suffixLen === 0) {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
          });
        }
        start = Math.max(0, fileSize - suffixLen);
        end = fileSize - 1;
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= fileSize || start > end) {
        return new Response(null, {
          status: 416,
          headers: { ...headers, 'Content-Range': `bytes */${fileSize}` }
        });
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`;
      headers['Content-Length'] = String(end - start + 1);
      if (file.type) headers['Content-Type'] = file.type;
      return new Response(method === 'HEAD' ? null : file.slice(start, end + 1), {
        status: 206,
        headers
      });
    }

    if (file.type) headers['Content-Type'] = file.type;
    headers['Content-Length'] = String(fileSize);
    return new Response(method === 'HEAD' ? null : (fileSize === 0 ? '' : file.full(fileSize)), { status: 200, headers });
  };
  (mw as any).__isStatic = true;
  return mw;
};