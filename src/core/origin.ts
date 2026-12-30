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
 * True when the `Host` of the request is a name that the owner of a page can point at this server (DNS rebinding). The
 * browser then lets the page read the answers. An IP address and `localhost` cannot be pointed anywhere else.
 */
export function mayBeRebound(req: Request, allowed: string[] = []): boolean {
  const host = req.headers.get('host');
  if (host === null || allowed.includes('*')) return false;
  const url = URL.canParse(`http://${host}`) ? new URL(`http://${host}`) : undefined;
  if (!url) return true;
  if (isLoopbackHost(url.hostname) || url.hostname.endsWith('.localhost') || /^(?:\[.*\]|\d+(?:\.\d+){3})$/.test(url.hostname)) return false;
  return !allowed.some((a) => URL.canParse(a) && normalizeHost(new URL(a).protocol, host) === new URL(a).host);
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
