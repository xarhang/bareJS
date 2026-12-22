/**
 * Runtime-agnostic route diagnostics shared by `BareJS` and `BareEdge`
 * (pure functions, zero `node:*` imports). Used for dev-time hints only.
 */
export interface RouteInfo { method: string; path: string }

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
};

/** Duplicate `METHOD path` registrations and sibling routes with conflicting param names. */
export function findRouteIssues(routes: readonly RouteInfo[]): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  const paramNameAt = new Map<string, string>();
  for (const r of routes) {
    const p = r.path || "/";
    const key = `${r.method} ${p}`;
    if (seen.has(key)) issues.push(`Duplicate route "${key}" — the earlier registration is overwritten. Did you register it twice?`);
    else seen.add(key);
    const segs = p.split("/");
    let prefix = "";
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i]!;
      if (s.charCodeAt(0) === 58 /* : */) {
        let name = s.endsWith("?") ? s.slice(1, -1) : s.slice(1);
        const brace = name.indexOf("{");
        if (brace !== -1) name = name.slice(0, brace);
        const prev = paramNameAt.get(prefix);
        if (prev === undefined) paramNameAt.set(prefix, name);
        else if (prev !== name) {
          const msg = `Param name conflict under "${prefix || "/"}": ":${prev}" vs ":${name}". Use the same name for sibling routes.`;
          if (!issues.includes(msg)) issues.push(msg);
        }
        prefix += (i === 0 ? "" : "/") + ":" + name;
      } else {
        prefix += (i === 0 ? "" : "/") + s;
      }
    }
  }
  return issues;
}

/**
 * Explains a 404/405-style miss: the path exists under another method, or a
 * (static or `:param`) route is within a small per-segment edit distance.
 */
export function suggestRoute(routes: readonly RouteInfo[], method: string, path: string): string | undefined {
  const m = method.toUpperCase();
  const norm = (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path) || "/";
  const reqSegs = norm.split("/");
  const limit = Math.max(1, Math.min(3, Math.floor(norm.length / 3)));
  const otherMethods = new Set<string>();
  let best: string | undefined;
  let bestD = Infinity;
  for (const r of routes) {
    const segs = (r.path || "/").split("/");
    if (segs.length !== reqSegs.length || segs.includes("*")) continue;
    let d = 0;
    for (let i = 0; i < segs.length && d <= limit; i++) {
      const s = segs[i]!;
      const reqSeg = reqSegs[i]!;
      if (s.charCodeAt(0) !== 58) {
        if (Math.abs(reqSeg.length - s.length) > limit - d) { d = limit + 1; break; }
        d += levenshtein(reqSeg, s);
      } else {
        const open = s.indexOf("{");
        const close = s.lastIndexOf("}");
        if (open !== -1 && close > open) {
          if (reqSeg.length > 256) { d = limit + 1; break; }
          try {
            if (!new RegExp(`^(?:${s.slice(open + 1, close)})$`).test(reqSeg)) {
              d = limit + 1;
              break;
            }
          } catch {
            // Invalid inline regex: ignore constraint during suggestion
          }
        }
      }
    }
    if (d === 0) {
      if (r.method !== m) otherMethods.add(r.method);
    } else if (d < bestD) {
      bestD = d;
      best = `${r.method} ${r.path || "/"}`;
    }
  }
  if (otherMethods.size > 0) return `"${norm}" exists for ${Array.from(otherMethods).join(", ")}, not ${m}.`;
  return best !== undefined && bestD <= limit ? `Did you mean "${best}"?` : undefined;
}
