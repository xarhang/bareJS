/**
 * Build-time Static Site Generator (`toSSG`) with fail-closed path-traversal protection.
 *
 * @module
 */

/** Configuration and type contract for `SSGFileWriter`. */
export interface SSGFileWriter {
  mkdir(path: string, opts?: { recursive?: boolean }): Promise<any>;
  writeFile(path: string, data: Uint8Array | string): Promise<any>;
}

/** Configuration and type contract for `ToSSGOptions`. */
export interface ToSSGOptions {
  /** Output directory on disk (default: `'./static'`). */
  dir?: string;
  /** Additional concrete routes to pre-render (useful for parameterized routes like `['/posts/hello']`). */
  routes?: string[];
  /** Emit `/about` as `/about/index.html` instead of `/about.html` (default: `false`). */
  dirIndex?: boolean;
  /** Optional custom filesystem writer (useful for testing or non-Node runtimes). */
  fs?: SSGFileWriter;
  /** Base origin used when invoking `app.fetch` (default: `'http://localhost'`). */
  origin?: string;
}

/** Configuration and type contract for `ToSSGResult`. */
export interface ToSSGResult {
  success: boolean;
  files: string[];
  error?: Error;
}

interface FetchableApp {
  fetch(req: Request): Response | Promise<Response>;
  routes?: Array<{ method: string; path: string }>;
  listRoutes?: () => Array<{ method: string; path: string }>;
}

const routeToFilePath = (dir: string, routePath: string, contentType: string, dirIndex: boolean): string => {
  const cleanDir = dir.replace(/\/+$/, '');
  const noQuery = routePath.split('?')[0]!.split('#')[0]!;
  let decoded = noQuery;
  if (noQuery.includes('%')) {
    try {
      decoded = decodeURIComponent(noQuery);
    } catch {
      throw new Error(`[BareJS SSG] Invalid route path (malformed encoding): ${routePath}`);
    }
  }
  let norm = (decoded.startsWith('/') ? decoded : '/' + decoded).replace(/\/+/g, '/');
  if (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1);
  if (
    norm.includes('\\') ||
    norm.includes('\0') ||
    norm.split('/').some((seg) => seg === '..' || seg === '.')
  ) {
    throw new Error(`[BareJS SSG] Invalid route path (path traversal): ${routePath}`);
  }
  if (norm === '/' || norm === '') return `${cleanDir}/index.html`;

  const lastSeg = norm.slice(norm.lastIndexOf('/') + 1);
  if (lastSeg.includes('.')) {
    return `${cleanDir}${norm}`;
  }

  const ct = contentType.toLowerCase();
  if (ct.includes('application/json')) return `${cleanDir}${norm}.json`;
  if (ct.includes('text/plain')) return `${cleanDir}${norm}.txt`;
  if (ct.includes('application/xml') || ct.includes('text/xml')) return `${cleanDir}${norm}.xml`;

  return dirIndex ? `${cleanDir}${norm}/index.html` : `${cleanDir}${norm}.html`;
};

/**
 * Build-time Static Site Generator (`toSSG`).
 * Pre-renders static `GET` routes (plus any explicit `options.routes`) into static files.
 */
export const toSSG = async (app: FetchableApp, options: ToSSGOptions = {}): Promise<ToSSGResult> => {
  const dir = options.dir ?? './static';
  const dirIndex = options.dirIndex ?? false;
  const origin = (options.origin ?? 'http://localhost').replace(/\/+$/, '');
  const files: string[] = [];

  try {
    let writer: SSGFileWriter;
    let nodeFs: typeof import('node:fs/promises') | null = null;
    let nodePath: typeof import('node:path') | null = null;
    let resolvedBaseDir = '';
    let realDir = '';
    let realDirPrefix = '';

    if (options.fs) {
      writer = options.fs;
    } else {
      nodeFs = await import('node:fs/promises');
      nodePath = await import('node:path');
      resolvedBaseDir = nodePath.resolve(dir);
      writer = {
        mkdir: (p, o) => nodeFs!.mkdir(p, o),
        writeFile: (p, d) => nodeFs!.writeFile(p, d)
      };
    }

    const ensureRealDir = async (): Promise<void> => {
      if (!nodeFs || !nodePath || realDir) return;
      await nodeFs.mkdir(resolvedBaseDir, { recursive: true });
      realDir = await nodeFs.realpath(resolvedBaseDir);
      realDirPrefix = realDir.endsWith(nodePath.sep) ? realDir : realDir + nodePath.sep;
    };

    const verifyBeforeMkdir = async (outPath: string, parentDir: string): Promise<void> => {
      if (!nodeFs || !nodePath) return;
      await ensureRealDir();
      const basePrefix = resolvedBaseDir.endsWith(nodePath.sep) ? resolvedBaseDir : resolvedBaseDir + nodePath.sep;
      const absOut = nodePath.resolve(outPath);
      const absParent = nodePath.resolve(parentDir);
      if (absOut !== resolvedBaseDir && !absOut.startsWith(basePrefix)) {
        throw new Error(`[BareJS SSG] Output path escapes output directory: ${outPath}`);
      }
      if (absParent !== resolvedBaseDir && !absParent.startsWith(basePrefix)) {
        throw new Error(`[BareJS SSG] Parent directory escapes output directory: ${parentDir}`);
      }
      const relParent = nodePath.relative(resolvedBaseDir, absParent);
      if (relParent.startsWith('..') || nodePath.isAbsolute(relParent)) {
        throw new Error(`[BareJS SSG] Parent directory escapes output directory: ${parentDir}`);
      }
      if (relParent) {
        const parts = relParent.split(nodePath.sep).filter(Boolean);
        let cur = realDir;
        for (let i = 0; i < parts.length; i++) {
          cur = nodePath.join(cur, parts[i]!);
          try {
            const lst = await nodeFs.lstat(cur);
            if (lst.isSymbolicLink()) {
              throw new Error(`[BareJS SSG] Refusing to traverse symlink inside output directory: ${cur}`);
            }
          } catch (e: any) {
            if (e?.code === 'ENOENT') break;
            throw e;
          }
        }
      }
    };

    const verifyBeforeWrite = async (outPath: string, parentDir: string): Promise<void> => {
      if (!nodeFs || !nodePath) return;
      await ensureRealDir();
      const targetParent = parentDir || resolvedBaseDir;
      const realParent = await nodeFs.realpath(targetParent);
      if (realParent !== realDir && !realParent.startsWith(realDirPrefix)) {
        throw new Error(`[BareJS SSG] Resolved parent directory escapes output directory: ${parentDir}`);
      }
      try {
        const lst = await nodeFs.lstat(outPath);
        if (lst.isSymbolicLink()) {
          throw new Error(`[BareJS SSG] Refusing to write through symlink: ${outPath}`);
        }
        const realOut = await nodeFs.realpath(outPath);
        if (!realOut.startsWith(realDirPrefix)) {
          throw new Error(`[BareJS SSG] Resolved output path escapes output directory: ${outPath}`);
        }
      } catch (e: any) {
        if (e?.code !== 'ENOENT') throw e;
      }
    };

    const targets = new Set<string>();
    const discovered = typeof app.listRoutes === 'function'
      ? app.listRoutes()
      : (Array.isArray(app.routes) ? app.routes : []);
    for (let i = 0; i < discovered.length; i++) {
      const r = discovered[i]!;
      if (r.method !== 'GET') continue;
      const p = r.path || '/';
      if (p.split('/').some((part) => part.startsWith(':') || part === '*')) continue;
      targets.add(p.startsWith('/') ? p : '/' + p);
    }
    if (options.routes) {
      for (let i = 0; i < options.routes.length; i++) {
        const p = options.routes[i]!;
        targets.add(p.startsWith('/') ? p : '/' + p);
      }
    }

    for (const routePath of targets) {
      // Fail-closed traversal check before dispatching app.fetch()
      routeToFilePath(dir, routePath, 'text/html', dirIndex);
      const res = await app.fetch(new Request(`${origin}${routePath}`, { method: 'GET' }));
      if (res.status < 200 || res.status >= 300) continue;

      const ct = res.headers.get('content-type') ?? 'text/html';
      const outPath = routeToFilePath(dir, routePath, ct, dirIndex);
      const parentDir = outPath.slice(0, outPath.lastIndexOf('/'));
      await verifyBeforeMkdir(outPath, parentDir || dir);
      if (parentDir) {
        await writer.mkdir(parentDir, { recursive: true });
      }
      await verifyBeforeWrite(outPath, parentDir || dir);
      const bytes = new Uint8Array(await res.arrayBuffer());
      await writer.writeFile(outPath, bytes);
      files.push(outPath);
    }

    return { success: true, files };
  } catch (err) {
    return {
      success: false,
      files,
      error: err instanceof Error ? err : new Error(String(err))
    };
  }
};
