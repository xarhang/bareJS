/**
 * Pure JS CIDR / trusted proxy IP matching — zero `node:*` imports.
 */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (let i = 0; i < 4; i++) {
    const v = Number(parts[i]);
    if (!Number.isInteger(v) || v < 0 || v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}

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
      const baseInt = ipv4ToInt(rule.slice(0, slash));
      const bits = Number(rule.slice(slash + 1));
      if (baseInt !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        if ((peerInt & mask) === (baseInt & mask)) return true;
      }
    }
  }
  return false;
}
