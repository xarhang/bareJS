/**
 * Pure JS CIDR / trusted proxy IP matching — zero `node:*` imports.
 */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (let i = 0; i < 4; i++) {
    const part = parts[i]!;
    if (part.length === 0 || part.length > 3 || (part.length > 1 && part[0] === '0')) return null;
    for (let j = 0; j < part.length; j++) {
      const c = part.charCodeAt(j);
      if (c < 48 || c > 57) return null;
    }
    const v = Number(part);
    if (v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

const IPV6_HOST_RE = /^\[[0-9a-fA-F:]+\](?::(\d{1,5}))?$/;
const NAME_HOST_RE = /^[a-zA-Z0-9_.-]+(?::(\d{1,5}))?$/;

/**
 * Validates an HTTP `Host` header value per RFC 9110 authority syntax (`host[:port]`).
 * Rejects path/query/fragment/userinfo characters (`/`, `\`, `?`, `#`, `@`, whitespace, control chars)
 * that could hijack URL path routing when interpolated into `http://${host}${path}`.
 */
export function isValidHostHeader(host: string): boolean {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) return false;
  const m = host.charCodeAt(0) === 91 /* '[' */ ? IPV6_HOST_RE.exec(host) : NAME_HOST_RE.exec(host);
  if (!m) return false;
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return false;
  }
  return true;
}

/** BareJS `isTrustedProxyIp` helper function. */
export function isTrustedProxyIp(peerIp: string | undefined, trustProxy: boolean | string[]): boolean {
  if (trustProxy === true) return true;
  if (!trustProxy || !Array.isArray(trustProxy) || trustProxy.length === 0 || typeof peerIp !== 'string' || !peerIp) return false;
  const normalized = peerIp.toLowerCase().startsWith('::ffff:') ? peerIp.slice(7) : peerIp;
  const peerInt = ipv4ToInt(normalized);
  for (let i = 0; i < trustProxy.length; i++) {
    const rule = trustProxy[i]!;
    if (rule === normalized || rule === peerIp) return true;
    const slash = rule.indexOf('/');
    if (slash !== -1 && peerInt !== null) {
      const bitsStr = rule.slice(slash + 1);
      if (bitsStr.length === 0 || bitsStr.length > 2) continue;
      let validDigits = true;
      for (let d = 0; d < bitsStr.length; d++) {
        const ch = bitsStr.charCodeAt(d);
        if (ch < 48 || ch > 57) { validDigits = false; break; }
      }
      if (!validDigits) continue;
      const baseInt = ipv4ToInt(rule.slice(0, slash));
      const bits = Number(bitsStr);
      if (baseInt !== null && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        if ((peerInt & mask) === (baseInt & mask)) return true;
      }
    }
  }
  return false;
}

/**
 * Extracts a client peer IP string from a raw IP string, `{ ip }` wrapper,
 * Deno `ServeHandlerInfo` (`remoteAddr.hostname`), or Bun `Server` (`requestIP(req)`).
 */
export function extractPeerIp(req: Request, peerIp?: any): string | undefined {
  if (!peerIp) return undefined;
  if (typeof peerIp === 'string') return peerIp;
  if (typeof peerIp.ip === 'string') return peerIp.ip;
  if (typeof peerIp.remoteAddr?.hostname === 'string') return peerIp.remoteAddr.hostname;
  if (typeof peerIp.requestIP === 'function') {
    const addr = peerIp.requestIP(req)?.address;
    if (typeof addr === 'string') return addr;
  }
  return undefined;
}
