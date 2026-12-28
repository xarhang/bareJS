import { resolve, sep } from 'node:path';
import { existsSync, realpathSync, statSync, type Stats } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { runtime } from '../runtime';
import { isProdEnv } from '../core/env';
import { requestOf } from '../core/head-request';
import { LazyContext, LazyReply } from '../core/lazy-request';
import { createNegotiator } from './accept-encoding';
import { isExactName, canSendOpened, isInside, lookAt, openInside, openPlain, openSibling, type OpenedFile } from './open-inside';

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
  /**
   * Send `app.js.br` or `app.js.gz` in place of `app.js` to a client that accepts it (default: false). The build of the app
   * makes these files. One that is older than its original, or not smaller, is not used.
   */
  precompressed?: boolean;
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
const DOT_SEGMENT_RE = /(?:^|[\\/])\./;
const ODD_SEGMENT_RE = /[\\/]{2}|(?:^|[\\/])\.\.?(?:[\\/]|$)/;

/** The types that the runtime gives, by extension. Each look at one makes a file object. */
const knownTypes = new Map<string, string>();
const typeOf = (path: string): string => {
  const dot = path.lastIndexOf('.');
  // `.js` and `js` are names without an extension
  if (dot <= path.lastIndexOf(sep) + 1 || path.length - dot > 16) return runtime.openFile(path).type;
  const extension = path.slice(dot);
  let type = knownTypes.get(extension);
  if (type === undefined) {
    ({ type } = runtime.openFile(path));
    if (knownTypes.size < 256) knownTypes.set(extension, type);
  }
  return type;
};

const PRECOMPRESSED = { br: '.br', gzip: '.gz' } as const;
type Precompressed = keyof typeof PRECOMPRESSED;

/** A compressed file next to the one that was asked for. `opened` is not there for a file that Bun sends by its name. */
interface Variant {
  encoding: Precompressed;
  realFile: string;
  st: Stats;
  opened: OpenedFile | null;
}

/** Tools that copy the time of the original may leave out the part below a second. */
const seconds = (ms: number): number => Math.floor(Number(ms) / 1000);

const openVariant = (accepted: ReadonlyArray<Precompressed | 'identity'>, source: string, size: number, mtimeMs: number, realRoot: string): Variant | null => {
  for (const encoding of accepted) {
    if (encoding === 'identity') break;
    const path = source + PRECOMPRESSED[encoding];
    if (!existsSync(path)) continue;
    try {
      const plain = openPlain(path, realRoot);
      let realFile: string;
      let opened: OpenedFile | null = plain;
      let st: Stats;
      if (plain) ({ realFile, st } = plain);
      else {
        // The same checks as for the original
        realFile = realpathSync.native(path);
        if (!isInside(realFile, realRoot)) continue;
        st = statSync(realFile);
        if (!st.isFile()) continue;
        if (canSendOpened(Number(st.size))) {
          opened = openInside(realFile, realRoot);
          if (!opened) continue;
          st = opened.st;
        }
      }
      if (st.isFile() && Number(st.size) > 0 && Number(st.size) < size && seconds(st.mtimeMs) >= seconds(mtimeMs)) {
        return { encoding, realFile, st, opened };
      }
      opened?.close();
    } catch { /* Gone, or not readable: the original is still there */ }
  }
  return null;
};

/**
 * The compressed file without opening the original, which is not sent. For two plain files next to each other: the folder
 * of the opened one is the folder of both. `null` when there is no good one, `undefined` for all that needs a closer look.
 */
const openVariantFirst = (accepted: ReadonlyArray<Precompressed | 'identity'>, source: string, realRoot: string): (Variant & { original: Stats; originalFile: string }) | null | undefined => {
  try {
    const original = lookAt(source);
    if (!original?.isFile()) return undefined;
    const size = Number(original.size);
    const isGood = (st: Stats): boolean => Number(st.size) > 0 && Number(st.size) < size && seconds(st.mtimeMs) >= seconds(original.mtimeMs);
    for (const encoding of accepted) {
      if (encoding === 'identity') break;
      const path = source + PRECOMPRESSED[encoding];
      const found = lookAt(path);
      if (!found) continue;
      if (!found.isFile() || !canSendOpened(Number(found.size))) return undefined;
      if (!isGood(found)) continue;
      const opened = openSibling(path, realRoot);
      if (!opened) return undefined;
      const { realFile, st } = opened;
      if (isGood(st)) return { encoding, realFile, st, opened, original, originalFile: realFile.slice(0, -PRECOMPRESSED[encoding].length) };
      opened.close();
      return undefined;
    }
    return null;
  } catch {
    return undefined;
  }
};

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
  const negotiate = options.precompressed ? createNegotiator<Precompressed>(['br', 'gzip']) : undefined;
  const variantFor = (req: Request, source: string, size: number, mtimeMs: number, realRoot: string): Variant | null => {
    const accept = negotiate && size > 0 ? req.headers?.get?.('accept-encoding') : undefined;
    return accept ? openVariant(negotiate!(accept), source, size, mtimeMs, realRoot) : null;
  };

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

  const serveSpaFallback = async (next: any, req: Request): Promise<Response | undefined> => {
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
      let sz = Number(opened.st.size);
      const isHead = req.method === 'HEAD';
      const sendBody = !isHead && sz > 0;
      if (!sendBody || !opened.st.isFile()) opened.close();
      if (!opened.st.isFile()) return downstream;
      const headers: Record<string, string> = {
        'Content-Type': typeOf(resolvedFallback) || 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      };
      if (negotiate) headers['Vary'] = 'Accept-Encoding';
      const variant = variantFor(req, fallbackPath, sz, Number(opened.st.mtimeMs), realRoot);
      if (variant) {
        headers['Content-Encoding'] = variant.encoding;
        if (!sendBody) variant.opened?.close();
        else {
          opened.close();
          sz = Number(variant.st.size);
          return new Response(variant.opened ? variant.opened.body(variant.realFile, 0, sz) : runtime.openFile(variant.realFile).full(sz), { headers });
        }
      }
      return new Response(sendBody ? opened.body(resolvedFallback, 0, sz) : (isHead ? null : ''), { headers });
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
    if (DOT_SEGMENT_RE.test(decodedPath) && decodedPath.split(/[\\/]/).some((seg) => seg.charCodeAt(0) === 46 && seg !== '.well-known' && seg !== '.' && seg !== '..')) {
      return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
    }

    const isOdd = DISGUISED_ESCAPE_RE.test(rawPath) || ODD_SEGMENT_RE.test(decodedPath);
    const filePath = isOdd || sep !== '/' || decodedPath.charCodeAt(0) !== 47 || decodedPath.endsWith('/')
      ? resolve(rootDir, decodedPath.replace(/^\/+/, ''))
      : rootPrefix + decodedPath.slice(1);

    if (filePath !== rootDir && !filePath.startsWith(rootPrefix)) {
      return ctx.status(403).send('Forbidden');
    }

    // Routes and middleware match the raw path. Another spelling of it (`/%61dmin/x`, `/a/..%2Fadmin/x`,
    // `//admin/x`) would skip their auth checks and still name the same file, so it is treated as missing.
    // The existence check saves requests for other routes three trips through the async file system queue.
    const accept = negotiate && !isOdd && knownRealRoot !== undefined ? req.headers?.get?.('accept-encoding') : undefined;
    const first = accept ? openVariantFirst(negotiate!(accept), filePath, knownRealRoot!) : undefined;
    if (
      isOdd ||
      (first === undefined && !existsSync(filePath) && (filePath.endsWith('.html') || !existsSync(`${filePath}.html`)))
    ) {
      return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
    }

    let realFile = filePath;
    /** The name that led to the file, such as that of the `index.html` of a folder. */
    let source = filePath;
    let fileSize = 0;
    let mtimeMs = 0;
    let etag = '';
    let opened: OpenedFile | null = null;

    // Before the first file, `knownRealRoot` is not there yet
    const plain = knownRealRoot !== undefined && !first ? openPlain(filePath, knownRealRoot) : null;
    if (plain) {
      opened = plain;
      realFile = plain.realFile;
      fileSize = Number(plain.st.size);
      mtimeMs = Math.floor(Number(plain.st.mtimeMs));
      etag = enableEtag ? `W/"${fileSize.toString(16)}-${mtimeMs.toString(16)}"` : '';
    }

    if (first) {
      opened = first.opened;
      realFile = first.originalFile;
      fileSize = Number(first.original.size);
    }

    const cached = plain || first ? undefined : metaCache?.get(filePath);
    let cacheValidated = Boolean(plain || first);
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
            return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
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
          source = cached.sourcePath;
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
            if (!isExactName(candidate.slice(rootPrefix.length), r, realRoot)) return null;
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
          return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
        }

        realFile = found.resolved;
        source = found.sourcePath;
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
        return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
      }
    }

    const openFirst = !plain && !first && canSendOpened(fileSize);
    try {
      if (openFirst) opened = openInside(realFile, await getRealRoot());
    } catch (err: any) {
      // A socket gives ENXIO, and on macOS EOPNOTSUPP, for which Node.js has only the number
      const isMissing = err?.errno === -102 || ['ENOENT', 'ENOTDIR', 'ENXIO', 'EOPNOTSUPP'].includes(err?.code);
      if (!isMissing) throw err;
      metaCache?.delete(filePath);
      return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
    }
    if (openFirst && !opened) {
      metaCache?.delete(filePath);
      return ctx.status(403).send('Forbidden');
    }
    let bodyTaken = false;
    try {
      if (opened && !first) {
        if (!opened.st.isFile()) {
          metaCache?.delete(filePath);
          return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();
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
      const type = typeOf(realFile);
      const variant = first !== undefined ? first : negotiate ? variantFor(req, source, fileSize, mtimeMs, knownRealRoot ?? await getRealRoot()) : null;
      if (variant) {
        if (variant !== first) opened?.close();
        opened = variant.opened;
        realFile = variant.realFile;
        fileSize = Number(variant.st.size);
        if (enableEtag) etag = `W/"${fileSize.toString(16)}-${Math.floor(Number(variant.st.mtimeMs)).toString(16)}-${variant.encoding}"`;
      }
      const takeBody = (start: number, end: number): any => {
        if (opened) {
          bodyTaken = true;
          return opened.body(realFile, start, end);
        }
        const file = runtime.openFile(realFile);
        return start === 0 && end === fileSize ? file.full(end) : file.slice(start, end);
      };

      const headers: Record<string, string> = {
        'cache-control': `public, max-age=${maxAge}`,
        'accept-ranges': 'bytes'
      };
      // Also when the original is sent: a cache may keep the reply for clients that accept more
      if (negotiate) headers['vary'] = 'Accept-Encoding';

      const reply = (status: number, body: any, length: number): Response => {
        if (variant) headers['content-encoding'] = variant.encoding;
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
        if (type) headers['content-type'] = type;
        return reply(206, method === 'HEAD' ? null : takeBody(start, end + 1), end - start + 1);
      }

      if (type) headers['content-type'] = type;
      return reply(200, method === 'HEAD' ? null : (fileSize === 0 ? '' : takeBody(0, fileSize)), fileSize);
    } finally {
      if (opened && !bodyTaken) opened.close();
    }
  };
  (mw as any).__isStatic = true;
  return mw;
};