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

export function parseIpv6Groups(addr: string): number[] | null {
  if (!addr || addr.indexOf(':') === -1 || addr.indexOf(':::') !== -1) return null;
  const halves = addr.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === '') return [];
    const segs = side.split(':');
    const out: number[] = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i]!;
      if (seg.length === 0) return null;
      if (allowIpv4Tail && i === segs.length - 1 && seg.indexOf('.') !== -1) {
        const v4 = ipv4ToInt(seg);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (seg.length > 4) return null;
      for (let j = 0; j < seg.length; j++) {
        const c = seg.charCodeAt(j);
        const isHex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
        if (!isHex) return null;
      }
      out.push(parseInt(seg, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(halves[0]!, false);
  const right = parseSide(halves[1]!, true);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  const groups = new Array<number>(8);
  let idx = 0;
  for (let i = 0; i < left.length; i++) groups[idx++] = left[i]!;
  for (let i = 0; i < missing; i++) groups[idx++] = 0;
  for (let i = 0; i < right.length; i++) groups[idx++] = right[i]!;
  return groups;
}

function ipv6ToBigInt(groups: number[]): bigint {
  let n = 0n;
  for (let i = 0; i < 8; i++) {
    n = (n << 16n) | BigInt(groups[i]!);
  }
  return n;
}

function parseNonNegativeDigits(str: string, maxLen: number): number | null {
  if (str.length === 0 || str.length > maxLen) return null;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 48 || c > 57) return null;
  }
  return Number(str);
}

const IPV6_HOST_RE = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/;
const NAME_HOST_RE = /^[a-zA-Z0-9_.-]+(?::(\d{1,5}))?$/;

/**
 * Validates an HTTP `Host` header value per RFC 9110 authority syntax (`host[:port]`).
 * Rejects path/query/fragment/userinfo characters (`/`, `\`, `?`, `#`, `@`, whitespace, control chars)
 * that could hijack URL path routing when interpolated into `http://${host}${path}`.
 */
export function isValidHostHeader(host: string): boolean {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) return false;
  if (host.charCodeAt(0) === 91 /* '[' */) {
    const m = IPV6_HOST_RE.exec(host);
    if (!m || parseIpv6Groups(m[1]!) === null) return false;
    if (m[2] !== undefined) {
      const port = Number(m[2]);
      if (!Number.isInteger(port) || port < 0 || port > 65535) return false;
    }
    return true;
  }
  const m = NAME_HOST_RE.exec(host);
  if (!m) return false;
  const colonIdx = host.indexOf(':');
  const namePart = colonIdx === -1 ? host : host.slice(0, colonIdx);
  if (namePart.length === 0 || namePart.charCodeAt(0) === 46 /* '.' */ || namePart.indexOf('..') !== -1) {
    return false;
  }
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) return false;
  }
  return true;
}

/** Drops the port that some proxies add to a forwarded address (`1.2.3.4:5678`, `[2001:db8::1]:5678`). */
export function stripForwardedPort(addr: string): string {
  if (addr.charCodeAt(0) === 91 /* '[' */) {
    const m = IPV6_HOST_RE.exec(addr);
    return m && parseIpv6Groups(m[1]!) ? m[1]! : addr;
  }
  const colon = addr.indexOf(':');
  return colon > 0 && ipv4ToInt(addr.slice(0, colon)) !== null && /^\d{1,5}$/.test(addr.slice(colon + 1))
    ? addr.slice(0, colon)
    : addr;
}

/** BareJS `isTrustedProxyIp` helper function. */
export function isTrustedProxyIp(peerIp: string | undefined, trustProxy: boolean | string[]): boolean {
  if (trustProxy === true) return true;
  if (!trustProxy || !Array.isArray(trustProxy) || trustProxy.length === 0 || typeof peerIp !== 'string' || !peerIp) return false;
  const peerLower = peerIp.trim().toLowerCase();
  if (!peerLower) return false;
  const normalized = peerLower.startsWith('::ffff:') ? peerLower.slice(7) : peerLower;
  let peerInt = ipv4ToInt(normalized);
  let peerV6Groups: number[] | null | undefined;
  const getPeerV6Groups = (): number[] | null => {
    if (peerV6Groups === undefined) {
      peerV6Groups = peerLower.indexOf(':') !== -1 ? parseIpv6Groups(peerLower) : null;
    }
    return peerV6Groups;
  };
  if (peerInt === null && peerLower.indexOf(':') !== -1) {
    const g = getPeerV6Groups();
    if (g && g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      peerInt = (((g[6]! << 16) | g[7]!) >>> 0);
    }
  }
  let peerV6Big: bigint | null | undefined;
  const getPeerV6Big = (): bigint | null => {
    if (peerV6Big === undefined) {
      const g = getPeerV6Groups();
      if (g) {
        peerV6Big = ipv6ToBigInt(g);
      } else if (peerInt !== null) {
        peerV6Big = (0xffffn << 32n) | BigInt(peerInt);
      } else {
        peerV6Big = null;
      }
    }
    return peerV6Big;
  };

  for (let i = 0; i < trustProxy.length; i++) {
    const rawRule = trustProxy[i];
    if (typeof rawRule !== 'string' || !rawRule) continue;
    const ruleLower = rawRule.trim().toLowerCase();
    if (!ruleLower) continue;
    const slash = ruleLower.indexOf('/');
    const normRule = slash === -1 && ruleLower.startsWith('::ffff:') ? ruleLower.slice(7) : ruleLower;
    if (normRule === normalized || ruleLower === peerLower) return true;

    if (slash !== -1) {
      const baseStr = ruleLower.slice(0, slash);
      const bitsStr = ruleLower.slice(slash + 1);
      if (baseStr.indexOf(':') !== -1) {
        const peerBig = getPeerV6Big();
        if (peerBig !== null) {
          const bits = parseNonNegativeDigits(bitsStr, 3);
          const baseGroups = parseIpv6Groups(baseStr);
          if (baseGroups !== null && bits !== null && bits >= 0 && bits <= 128) {
            if (bits === 0) return true;
            const shift = BigInt(128 - bits);
            if ((peerBig >> shift) === (ipv6ToBigInt(baseGroups) >> shift)) return true;
          }
        }
      } else if (peerInt !== null) {
        const bits = parseNonNegativeDigits(bitsStr, 2);
        const baseInt = ipv4ToInt(baseStr);
        if (baseInt !== null && bits !== null && bits >= 0 && bits <= 32) {
          const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
          if ((peerInt & mask) === (baseInt & mask)) return true;
        }
      }
    } else if (ruleLower.indexOf(':') !== -1) {
      const ruleGroups = parseIpv6Groups(ruleLower);
      if (ruleGroups !== null) {
        if (peerInt !== null && ruleGroups[0] === 0 && ruleGroups[1] === 0 && ruleGroups[2] === 0 && ruleGroups[3] === 0 && ruleGroups[4] === 0 && ruleGroups[5] === 0xffff) {
          const ruleV4 = (((ruleGroups[6]! << 16) | ruleGroups[7]!) >>> 0);
          if (ruleV4 === peerInt) return true;
        }
        const peerBig = getPeerV6Big();
        if (peerBig !== null && peerBig === ipv6ToBigInt(ruleGroups)) return true;
      }
    } else if (peerInt !== null) {
      const ruleInt = ipv4ToInt(ruleLower);
      if (ruleInt !== null && ruleInt === peerInt) return true;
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
    // The client is already gone. It must not look like loopback (the default without a peer source).
    return typeof addr === 'string' ? addr : '0.0.0.0';
  }
  return undefined;
}

/** One IPv6 client usually controls a whole /64, so every address in it shares a key. */
export const ipKey = (ip: string): string => {
  if (ip.indexOf(':') === -1) return ip;
  const g = parseIpv6Groups(ip.split('%', 1)[0]!);
  if (!g) return ip;
  if (g[5] === 0xffff && !g[0] && !g[1] && !g[2] && !g[3] && !g[4]) {
    return `${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`;
  }
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
};
