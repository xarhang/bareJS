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
    if (options.fs) {
      writer = options.fs;
    } else {
      const nodeFs = await import('node:fs/promises');
      writer = {
        mkdir: (p, o) => nodeFs.mkdir(p, o),
        writeFile: (p, d) => nodeFs.writeFile(p, d)
      };
    }

    const targets = new Set<string>();
    if (Array.isArray(app.routes)) {
      for (let i = 0; i < app.routes.length; i++) {
        const r = app.routes[i]!;
        if (r.method !== 'GET') continue;
        const p = r.path || '/';
        if (p.includes(':') || p.includes('*')) continue;
        targets.add(p.startsWith('/') ? p : '/' + p);
      }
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
      if (parentDir) {
        await writer.mkdir(parentDir, { recursive: true });
      }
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
