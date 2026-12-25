/** Requests arrive percent-encoded, so `/ລາວ/:id` has to be. Parameter names and `{regex}` parts stay as written. */
export const encodeRoutePath = (path: string): string =>
  /[^\x00-\x7F]/.test(path)
    ? path.replace(/\{[^}]*\}|:[^/{?]+|[^\x00-\x7F]+/g, (part) => (part[0] === '{' || part[0] === ':' ? part : encodeURIComponent(part)))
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
