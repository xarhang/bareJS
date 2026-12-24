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
