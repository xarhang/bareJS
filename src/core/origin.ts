/**
 * Browser `Origin` checks for endpoints that CORS does not protect (WebSocket upgrades, MCP).
 */

/** Host with the scheme's default port removed, or `undefined` when it cannot be parsed. */
const normalizeHost = (protocol: string, host: string): string | undefined => {
  try {
    return new URL(`${protocol}//${host}`).host;
  } catch {
    return undefined;
  }
};

const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);

/**
 * The `Host` of the request, without its port, when it is a name that the owner of a page can point at this server (DNS
 * rebinding). The browser then lets the page read the answers. `undefined` for an IP address and `localhost`, which
 * cannot be pointed anywhere else, and `''` for a host that is not valid.
 */
const namedHost = (req: Request): string | undefined => {
  const host = req.headers.get('host');
  if (host === null) return undefined;
  if (!URL.canParse(`http://${host}`)) return '';
  const { hostname } = new URL(`http://${host}`);
  return isLoopbackHost(hostname) || hostname.endsWith('.localhost') || /^(?:\[.*\]|\d+(?:\.\d+){3})$/.test(hostname) ? undefined : hostname;
};

/** True when the request may come from a page that uses DNS rebinding. `allowed` has origins, or `*`. */
export function mayBeRebound(req: Request, allowed: string[] = []): boolean {
  if (allowed.includes('*') || namedHost(req) === undefined) return false;
  const host = req.headers.get('host')!;
  return !allowed.some((a) => URL.canParse(a) && normalizeHost(new URL(a).protocol, host) === new URL(a).host);
}

/** The same for a list of host names. `.example.com` also allows the names below it. The port does not count. */
export function isUnknownHost(req: Request, allowed: string[] = []): boolean {
  if (allowed.includes('*')) return false;
  const name = namedHost(req);
  return name !== undefined && !allowed.some((a) => {
    const host = a.toLowerCase();
    return host !== '' && (host[0] === '.' ? name === host.slice(1) || name.endsWith(host) : name === host);
  });
}

/**
 * True when the request has no `Origin` (not a cross-origin browser call), the origin is listed,
 * or it names the same host as the request. `loopbackOnly` limits the same-host rule to loopback
 * hosts, because a rebound DNS name also matches its own `Host` header.
 */
export function isAllowedOrigin(req: Request, allowed: string[] = [], loopbackOnly = false): boolean {
  const origin = req.headers.get('origin');
  if (origin === null) return true;
  if (allowed.includes('*')) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // includes the opaque origin "null"
  }
  if (allowed.some((a) => a.replace(/\/$/, '').toLowerCase() === parsed.origin)) return true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (loopbackOnly && !isLoopbackHost(parsed.hostname)) return false;
  const host = req.headers.get('host') ?? new URL(req.url).host;
  return normalizeHost(parsed.protocol, host) === parsed.host;
}
