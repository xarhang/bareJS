/**
 * Layer 1 — Differential Oracle Testing
 *
 * Generates randomized route tables (static, :param, :id{regex}, :opt?, * wildcard, nested groups,
 * plus 25+ route tables that trigger Compact JIT mode) and fires hundreds of randomized HTTP requests
 * through THREE independent BareJS execution engines simultaneously:
 *   1. JIT Compiled `BareJS` (default V8/JSC generated fetch)
 *   2. Interpreted `BareJS` (CSP / `--disallow-code-generation-from-strings` fallback via `createInterpretedFetch`)
 *   3. `BareEdge` (`barejs/edge` zero-Node Radix engine)
 *
 * Any divergence in status code, matched route ID, extracted params, or response body is a REAL engine bug.
 */

import { BareJS } from '../../src/core/bare';
import { Context } from '../../src/core/context';
import { createInterpretedFetch } from '../../src/core/interpreted-fetch';
import { BareEdge } from '../../src/edge';
import { createRng, EVIL_SEGMENTS, assertNoPrototypePollution, type LayerReport, type Rng } from './prng';

interface RouteSpec {
  id: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  groupPrefix?: string;
}

const SEG_POOL = ['users', 'orders', 'items', 'v1', 'v2', 'posts', 'meta', 'a', 'b', 'c', 'files', 'tags', 'stats'];
const METHODS: Array<'GET' | 'POST' | 'PUT' | 'DELETE'> = ['GET', 'POST', 'PUT', 'DELETE'];

function generateRouteSpecs(rng: Rng, routeCount: number): RouteSpec[] {
  const specs: RouteSpec[] = [];
  const usedSignatures = new Set<string>();

  // Always include root + some static/dynamic/optional/regex/wildcard mixes
  const addIfUnique = (method: RouteSpec['method'], path: string, groupPrefix?: string) => {
    const full = ((groupPrefix ?? '') + '/' + path).replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    // Avoid ambiguous duplicate param patterns at the exact same shape (e.g. /:a vs /:b)
    const shape = full.replace(/:[^/]+/g, ':_');
    const key = `${method}:${shape}`;
    if (usedSignatures.has(key)) return;
    usedSignatures.add(key);
    specs.push({ id: `r${specs.length}`, method, path, groupPrefix });
  };

  addIfUnique('GET', '/');
  addIfUnique('GET', '/health');
  addIfUnique('GET', '/users/:id{[0-9]+}');
  addIfUnique('GET', '/users/me');
  addIfUnique('GET', '/docs/:lang?/intro');
  addIfUnique('GET', '/files/*');
  addIfUnique('POST', '/orders/:orderId/items/:itemId');

  let attempts = 0;
  while (specs.length < routeCount && attempts < routeCount * 6) {
    attempts++;
    const method = rng.pick(METHODS);
    const kind = rng.int(0, 5);
    const s1 = rng.pick(SEG_POOL);
    const s2 = rng.pick(SEG_POOL);

    if (kind === 0) {
      // Static 1-3 segments
      const depth = rng.int(1, 3);
      const segs = Array.from({ length: depth }, () => rng.pick(SEG_POOL));
      addIfUnique(method, '/' + segs.join('/'));
    } else if (kind === 1) {
      // Dynamic param
      addIfUnique(method, `/${s1}/:id/${s2}`);
    } else if (kind === 2) {
      // Regex constrained param
      addIfUnique(method, `/${s1}/:num{[0-9]+}`);
    } else if (kind === 3) {
      // Optional param
      addIfUnique(method, `/${s1}/:opt?/${s2}`);
    } else if (kind === 4) {
      // Wildcard
      addIfUnique(method, `/${s1}/${s2}/*`);
    } else {
      // Grouped route with prefix
      addIfUnique(method, `/${s2}/:slug`, `/g_${s1}`);
    }
  }
  return specs;
}

function generateRequestPaths(rng: Rng, specs: RouteSpec[], count: number): Array<{ method: string; path: string }> {
  const reqs: Array<{ method: string; path: string }> = [];

  // 1. Concrete paths synthesized from each route spec (with normal + tricky encodings + double/trailing slashes)
  for (const spec of specs) {
    const full = ((spec.groupPrefix ?? '') + '/' + spec.path).replace(/\/+/g, '/');
    const concrete = full
      .replace(/:([a-zA-Z0-9_]+)\{\[0-9\]\+\}/g, () => String(rng.int(1, 9999)))
      .replace(/:([a-zA-Z0-9_]+)\?/g, () => (rng.bool(0.5) ? '' : rng.string(4)))
      .replace(/:([a-zA-Z0-9_]+)/g, () => (rng.bool(0.3) ? encodeURIComponent(rng.pick(['hello world', 'a-b_c', '42', 'ສະບາຍດີ'])) : rng.string(5)))
      .replace(/\/\*$/, () => `/${rng.string(4)}/${rng.string(3)}`)
      .replace(/\/+/g, '/') || '/';

    reqs.push({ method: spec.method, path: concrete });
    // Also test trailing slash & double slash normalization & HEAD on GET
    if (rng.bool(0.35)) reqs.push({ method: spec.method, path: concrete === '/' ? '//' : `${concrete}/` });
    if (rng.bool(0.25)) reqs.push({ method: spec.method, path: concrete.replace('/', '//') });
    if (spec.method === 'GET' && rng.bool(0.3)) reqs.push({ method: 'HEAD', path: concrete });
  }

  // 2. Purely random / adversarial / near-miss paths
  while (reqs.length < count) {
    const method = rng.pick([...METHODS, 'HEAD'] as const);
    const depth = rng.int(0, 4);
    const segs: string[] = [];
    for (let i = 0; i < depth; i++) {
      if (rng.bool(0.55)) segs.push(rng.pick(SEG_POOL));
      else if (rng.bool(0.5)) segs.push(String(rng.int(0, 500)));
      else segs.push(rng.pick(EVIL_SEGMENTS));
    }
    const base = '/' + segs.join('/');
    const query = rng.bool(0.4) ? `?k=${encodeURIComponent(rng.pick(EVIL_SEGMENTS))}&n=${rng.int(0, 99)}` : '';
    reqs.push({ method, path: base + query });
  }
  return reqs.slice(0, count);
}

function buildInterpretedFetcher(app: BareJS): (req: Request) => Promise<Response> {
  // Compile first so `app.tree` and handlers are populated identically to JIT mode
  app.compile();
  const host = app as any;
  const interpreted = createInterpretedFetch({
    tree: host.tree,
    trustProxyBox: host._trustProxyBox,
    isLog: false,
    emitStructuredLog: () => {},
    runGlobalOptions: null,
    runStatic: null,
    hNotFound: host.notFoundHandler,
    hError: host.errorHandler,
    applyCtxHeaders: (res: Response, ctx: Context) => {
      if (!ctx._headers && !ctx._setCookies) return res;
      const h = new Headers(res.headers);
      if (ctx._headers) {
        for (const [k, v] of Object.entries(ctx._headers)) {
          if (v !== undefined && !h.has(k)) h.set(k, v);
        }
      }
      if (ctx._setCookies) {
        for (const c of ctx._setCookies) h.append('set-cookie', c);
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
    },
    apply404Cors: null
  });

  // Match BareJS HEAD -> GET fallback + body stripping semantics
  const probeCtx = { params: {} } as unknown as Context;
  return async (req: Request): Promise<Response> => {
    if (req.method !== 'HEAD') return await interpreted(req);
    const url = req.url;
    const s = url.indexOf('/', 8);
    const q = s === -1 ? -1 : url.indexOf('?', s);
    const rawSlice = s === -1 ? '/' : (q === -1 ? url.slice(s) : url.slice(s, q));
    const rawPath = rawSlice.indexOf('//') !== -1 ? rawSlice.replace(/\/+/g, '/') : rawSlice;
    const hasExplicitHead = host.tree.lookup('HEAD', rawPath, 0, probeCtx) !== null;
    const dispatchReq = !hasExplicitHead && host.tree.lookup('GET', rawPath, 0, probeCtx) !== null
      ? new Request(req.url, { method: 'GET', headers: req.headers })
      : req;
    const res = await interpreted(dispatchReq);
    try { res.body?.cancel?.().catch?.(() => {}); } catch {}
    return new Response(null, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
}

function mountSpecs(specs: RouteSpec[], target: 'bare' | 'edge'): BareJS | BareEdge {
  const app: any = target === 'bare' ? new BareJS() : new BareEdge();
  const groupMw = async (ctx: any, next: any) => {
    ctx.setHeader('x-group-mw', '1');
    return next();
  };

  for (const spec of specs) {
    const handler = (ctx: any) => ({
      id: spec.id,
      params: { ...ctx.params },
      q: ctx.query.k ?? null
    });
    const m = spec.method.toLowerCase();
    if (spec.groupPrefix) {
      app.group(spec.groupPrefix, groupMw, (sub: any) => {
        sub[m](spec.path, handler);
      });
    } else {
      app[m](spec.path, handler);
    }
  }
  return app;
}

export async function runLayer1Differential(options: { seed?: number; rounds?: number; requestsPerRound?: number } = {}): Promise<LayerReport> {
  const t0 = performance.now();
  const rng = createRng(options.seed);
  const rounds = options.rounds ?? 4;
  const requestsPerRound = options.requestsPerRound ?? 120;
  const failures: string[] = [];
  let checks = 0;

  // Test both small route tables (< 20 routes, Standard JIT) and large tables (26+ routes, Compact JIT)
  const routeCounts = [10, 14, 26, 34];

  for (let round = 0; round < rounds; round++) {
    const routeCount = routeCounts[round % routeCounts.length]!;
    const specs = generateRouteSpecs(rng, routeCount);

    const jitApp = mountSpecs(specs, 'bare') as BareJS;
    jitApp.compile();

    const interpApp = mountSpecs(specs, 'bare') as BareJS;
    const interpFetch = buildInterpretedFetcher(interpApp);

    const edgeApp = mountSpecs(specs, 'edge') as BareEdge;

    const reqs = generateRequestPaths(rng, specs, requestsPerRound);

    for (const r of reqs) {
      let url: string;
      try {
        url = new URL(r.path, 'http://localhost').toString();
      } catch {
        // Skip syntactically impossible WHATWG URLs (e.g. invalid host)
        continue;
      }

      const [resJit, resInterp, resEdge] = await Promise.all([
        jitApp.fetch(new Request(url, { method: r.method })),
        interpFetch(new Request(url, { method: r.method })),
        edgeApp.fetch(new Request(url, { method: r.method }))
      ]);

      const [txtJit, txtInterp, txtEdge] = await Promise.all([
        resJit.text(),
        resInterp.text(),
        resEdge.text()
      ]);
      checks++;

      // 1. JIT vs Interpreted MUST be 100% identical
      if (resJit.status !== resInterp.status || txtJit !== txtInterp) {
        failures.push(
          `[seed=${rng.seed} round=${round}] JIT vs Interpreted mismatch on ${r.method} ${r.path}: ` +
          `JIT=(${resJit.status} ${txtJit}) vs Interp=(${resInterp.status} ${txtInterp})`
        );
      }

      // 2. JIT vs BareEdge MUST match status + route match + params + group middleware header
      if (resJit.status !== resEdge.status) {
        failures.push(
          `[seed=${rng.seed} round=${round}] JIT vs BareEdge status mismatch on ${r.method} ${r.path}: ` +
          `JIT=(${resJit.status} ${txtJit}) vs Edge=(${resEdge.status} ${txtEdge})`
        );
      } else if (resJit.status === 200 && r.method !== 'HEAD') {
        if (txtJit !== txtEdge) {
          failures.push(
            `[seed=${rng.seed} round=${round}] JIT vs BareEdge body/params mismatch on ${r.method} ${r.path}: ` +
            `JIT=${txtJit} vs Edge=${txtEdge}`
          );
        }
        const gJit = resJit.headers.get('x-group-mw');
        const gEdge = resEdge.headers.get('x-group-mw');
        if (gJit !== gEdge) {
          failures.push(
            `[seed=${rng.seed} round=${round}] JIT vs BareEdge group middleware header mismatch on ${r.method} ${r.path}: ` +
            `JIT=${gJit} vs Edge=${gEdge}`
          );
        }
      }

      if (failures.length >= 10) break;
    }
    if (failures.length >= 10) break;
  }

  assertNoPrototypePollution('Layer 1 Differential Oracle');

  return {
    layer: 'Layer 1 — Differential Oracle (JIT vs Interpreted vs BareEdge)',
    passed: failures.length === 0,
    checks,
    durationMs: Math.round(performance.now() - t0),
    failures
  };
}
