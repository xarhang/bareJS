/** Where the `{regex}` that opens at `open` ends: at the `}` that closes it, or -1. */
const patternEnd = (path: string, open: number): number => {
  let depth = 0;
  let inClass = false;
  for (let i = open; i < path.length; i++) {
    const c = path[i];
    if (c === '\\') i++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i;
  }
  return -1;
};

/**
 * Writes a `/` in a pattern, as in `/:id{[^/]+}`, as `\x2f`, which is the same for a regular expression. So everything
 * that reads the path of a route can split it at `/`. `rest` gets the parts of the path outside the patterns.
 */
export const escapePatterns = (path: string, rest = (part: string): string => part): string => {
  let out = '';
  let from = 0;
  for (const m of path.matchAll(/(?:^|\/):[^/{?]+\{/g)) {
    if (m.index < from) continue;
    const open = m.index + m[0].length - 1;
    const end = patternEnd(path, open);
    if (end === -1) break;
    out += rest(path.slice(from, open)) + path.slice(open, end + 1).replace(/\\[^]|\//g, (c) => (c === '/' || c === '\\/' ? '\\x2f' : c));
    from = end + 1;
  }
  return out + rest(path.slice(from));
};

/** The path of a route with one `/` between its parts, and none in a pattern. */
export const cleanRoutePath = (path: string): string => escapePatterns(path, (part) => part.replace(/\/+/g, '/'));

/** Requests arrive percent-encoded, so `/ລາວ/:id` has to be. Parameters stay as written, with their `{regex}`. */
export const encodeRoutePath = (path: string): string =>
  /[^\x00-\x7F]/.test(path)
    ? path.split('/').map((part) => (part[0] === ':' ? part : part.replace(/[^\x00-\x7F]+/g, encodeURIComponent))).join('/')
    : path;

export const isValidUrl = (url: string): boolean => {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
};

/**
 * Gives `//admin///x` the url of the route it matches, `/admin/x`. Otherwise a hook or middleware that compares the path
 * of `req.url` with `/admin` would let the request through. The query string stays as it is. A url without a valid host
 * gets one. Returns the origin and the slash after it when that part of the url was valid.
 */
export const fixRequestUrl = (req: Request): string | undefined => {
  let { url } = req;
  let origin: string | undefined;
  let start = url.indexOf('/', 8);
  // Bun gives only the path for some `Host` values that are not valid, and `http://%/path` for others
  if (url.charCodeAt(0) === 47) start = 0;
  else if (start === -1) return;
  else if (isValidUrl(url.slice(0, start + 1))) origin = url.slice(0, start + 1);
  if (origin === undefined) {
    url = `http://localhost${url.slice(start)}`;
    start = 16;
    Object.defineProperty(req, 'url', { value: url, configurable: true });
  }
  const end = url.indexOf('?', start);
  const path = end === -1 ? url.slice(start) : url.slice(start, end);
  if (path.indexOf('//') !== -1) {
    const value = url.slice(0, start) + path.replace(/\/+/g, '/') + (end === -1 ? '' : url.slice(end));
    Object.defineProperty(req, 'url', { value, configurable: true });
  }
  return origin;
};

/** Each `:name`, `:name?`, `:name{regex}` and `:name{regex}?` of a route. A name can hold any letter, as `:user-id` does. */
export const PATH_PARAMS = /(^|\/):([^/{?]+)(?:\{[^/]*\})?(\?)?(?=\/|$)/g;

/** The paths of a route with optional `:param?` parts: `/:lang?/docs` gives `/docs` and `/:lang/docs`. */
export const expandOptional = (fullPath: string): string[] => {
  if (!fullPath.includes('?')) return [fullPath];
  const parts = fullPath.split('/').filter(Boolean);
  const hasOptParam = parts.some((p) => p.startsWith(':') && p.endsWith('?'));
  if (!hasOptParam) return [fullPath];

  let paths: string[] = [''];
  let i = 0;
  while (i < parts.length) {
    const part = parts[i]!;
    if (part.startsWith(':') && part.endsWith('?')) {
      let j = i;
      while (j < parts.length && parts[j]!.startsWith(':') && parts[j]!.endsWith('?')) j++;
      const prefixes: string[] = [''];
      let acc = '';
      for (let k = i; k < j; k++) {
        acc += '/' + parts[k]!.slice(0, -1);
        prefixes.push(acc);
      }
      const next: string[] = [];
      for (let p = 0; p < paths.length; p++) {
        for (let q = 0; q < prefixes.length; q++) {
          next.push(paths[p]! + prefixes[q]!);
        }
      }
      paths = next;
      i = j;
    } else {
      for (let p = 0; p < paths.length; p++) {
        paths[p] = paths[p]! + '/' + part;
      }
      i++;
    }
  }
  return Array.from(new Set(paths));
};
