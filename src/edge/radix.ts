/**
 * Lightweight Radix Tree Router for `barejs/edge` — zero `node:*` imports.
 */
import { FORBIDDEN_KEYS, type EdgeHandler, type EdgeMiddleware } from './context';

/** Configuration and type contract for `EdgeRouteEntry`. */
export interface EdgeRouteEntry<Env> {
  /** How many of the app's middleware were there before the route. Only these run for it. */
  covered: number;
  middlewares: EdgeMiddleware<Env>[];
  handler: EdgeHandler<Env>;
}

/** The paths of a route with optional `:param?` segments, e.g. `/:lang?/docs` gives `/docs` and `/:lang/docs`. */
export const expandOptional = (path: string): string[] => {
  const segs = path.split('/').filter(Boolean);
  const optIdx = segs.findIndex((s) => s.startsWith(':') && s.endsWith('?'));
  if (optIdx === -1) return [path];
  const without = '/' + segs.filter((_, i) => i !== optIdx).join('/');
  const withParam = '/' + segs.map((s, i) => (i === optIdx ? s.slice(0, -1) : s)).join('/');
  return [...expandOptional(without), ...expandOptional(withParam)];
};

/** A router tree for one method. `Entry` is what `search()` gives for a route. */
export class EdgeRadixNode<Entry> {
  children: Record<string, EdgeRadixNode<Entry>> = Object.create(null);
  regexNodes: Array<{ pattern: string; regex: RegExp; target: EdgeRadixNode<Entry> }> = [];
  paramNode: EdgeRadixNode<Entry> | null = null;
  wildcardNode: EdgeRadixNode<Entry> | null = null;
  entry: Entry | null = null;
  paramNames: string[] = [];

  insert(path: string, entry: Entry): void {
    let node: EdgeRadixNode<Entry> = this;
    const parts = path.split('/').filter(Boolean);
    const paramNames: string[] = [];
    for (const part of parts) {
      if (part === '*') {
        if (!node.wildcardNode) node.wildcardNode = new EdgeRadixNode<Entry>();
        node = node.wildcardNode;
        break;
      } else if (part.startsWith(':')) {
        const braceStart = part.indexOf('{');
        if (braceStart > 1 && part.endsWith('}')) {
          const paramName = part.slice(1, braceStart);
          const pattern = part.slice(braceStart + 1, -1);
          let rNode = node.regexNodes.find((r) => r.pattern === pattern);
          if (!rNode) {
            rNode = { pattern, regex: new RegExp(`^(?:${pattern})$`), target: new EdgeRadixNode<Entry>() };
            node.regexNodes.push(rNode);
          }
          paramNames.push(paramName);
          node = rNode.target;
        } else {
          if (!node.paramNode) node.paramNode = new EdgeRadixNode<Entry>();
          paramNames.push(part.slice(1));
          node = node.paramNode;
        }
      } else {
        if (!node.children[part]) node.children[part] = new EdgeRadixNode<Entry>();
        node = node.children[part]!;
      }
    }
    node.entry = entry;
    node.paramNames = paramNames;
  }

  search(pathname: string): { entry: Entry; params: Record<string, string> } | null {
    const safeDecode = (v: string): string => {
      if (v.indexOf('%') === -1) return v;
      try { return decodeURIComponent(v); } catch { return v; }
    };
    const parts = pathname.split('/').filter(Boolean);
    const match = (
      node: EdgeRadixNode<Entry>,
      idx: number,
      vals: string[]
    ): { entry: Entry; params: Record<string, string> } | null => {
      if (idx === parts.length) {
        if (node.entry) {
          const params: Record<string, string> = Object.create(null);
          for (let i = 0; i < node.paramNames.length; i++) {
            const name = node.paramNames[i]!;
            if (!FORBIDDEN_KEYS.has(name)) params[name] = safeDecode(vals[i]!);
          }
          return { entry: node.entry, params };
        }
        if (node.wildcardNode && node.wildcardNode.entry) {
          const params: Record<string, string> = Object.create(null);
          for (let i = 0; i < node.wildcardNode.paramNames.length; i++) {
            const name = node.wildcardNode.paramNames[i]!;
            if (!FORBIDDEN_KEYS.has(name)) params[name] = safeDecode(vals[i]!);
          }
          params['*'] = '';
          return { entry: node.wildcardNode.entry, params };
        }
        return null;
      }
      const seg = parts[idx]!;
      const child = node.children[seg];
      if (child) {
        const res = match(child, idx + 1, vals);
        if (res) return res;
      }
      // Check what the handler will receive, so `%2e` cannot pass a pattern that excludes `.`
      const decoded = node.regexNodes.length > 0 ? safeDecode(seg) : seg;
      for (let i = 0; i < node.regexNodes.length; i++) {
        const rn = node.regexNodes[i]!;
        if (rn.regex.test(decoded)) {
          vals.push(seg);
          const res = match(rn.target, idx + 1, vals);
          if (res) return res;
          vals.pop();
        }
      }
      if (node.paramNode) {
        vals.push(seg);
        const res = match(node.paramNode, idx + 1, vals);
        if (res) return res;
        vals.pop();
      }
      if (node.wildcardNode && node.wildcardNode.entry) {
        const params: Record<string, string> = Object.create(null);
        for (let i = 0; i < node.wildcardNode.paramNames.length; i++) {
          const name = node.wildcardNode.paramNames[i]!;
          if (!FORBIDDEN_KEYS.has(name)) params[name] = safeDecode(vals[i]!);
        }
        params['*'] = parts.slice(idx).map(safeDecode).join('/');
        return { entry: node.wildcardNode.entry, params };
      }
      return null;
    };
    return match(this, 0, []);
  }
}
