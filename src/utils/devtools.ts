/**
 * Live visual profiler, SSE request waterfall, and SSRF-safe replay DevTools plugin (`/__bare`).
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { clusterLink, sharedId } from '../core/cluster-link';
import { isHarmlessHeader } from '../core/known-headers';
import type { Context } from '../core/context';
import { getNodeEnv, isProdEnv } from '../core/env';
import { isUnknownHost } from '../core/origin';

/** Configuration and type contract for `DevtoolsOptions`. */
export interface DevtoolsOptions {
  /** Mount path for the DevTools dashboard & API (default: `'/__bare'`). */
  path?: string;
  /**
   * Explicitly enable/disable DevTools. Defaults to `false` when `NODE_ENV === 'production'`, and on Cloudflare Workers
   * and other edge runtimes that do not set `NODE_ENV`, because a deployed Worker looks the same as a local one.
   */
  enabled?: boolean;
  /** Maximum number of recent requests retained in the ring buffer (default: `200`). */
  maxEntries?: number;
  /** Header names to redact before storage/display, besides every header that DevTools does not know. */
  redactHeaders?: string[];
  /** Header names to show although DevTools does not know them. An unknown header may be a login that a proxy added. */
  showHeaders?: string[];
  /** Allow 1-click in-memory request replay from the UI (default: `true`). */
  allowReplay?: boolean;
  /**
   * Names under which DevTools may be opened, besides `localhost` and IP addresses, such as `['myapp.local']`, or
   * `['.example.dev']` with all names below it. `'*'` allows any. Any other name may be that of a website that points it
   * at your machine to read your requests (DNS rebinding).
   */
  allowedHosts?: string[];
}

/** Configuration and type contract for `DevtoolsEntry`. */
export interface DevtoolsEntry {
  id: number;
  timestamp: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  reqHeaders: Record<string, string>;
  resHeaders: Record<string, string>;
}

const DEFAULT_REDACT = ['authorization', 'cookie', 'set-cookie', 'x-api-key', 'proxy-authorization'];

const KNOWN_RESPONSE_HEADER =
  /^(?:access-control-.+|age|allow|cross-origin-.+|etag|expires|last-modified|link|location|permissions-policy|referrer-policy|retry-after|server|server-timing|strict-transport-security|vary|x-cache|x-content-type-options|x-dns-prefetch-control|x-download-options|x-frame-options|x-idempotent-replayed|x-permitted-cross-domain-policies|x-powered-by|x-ratelimit-.+|x-response-time|x-xss-protection)$/;

/** How many live events may wait for a slow `/stream` reader before new ones are dropped. */
const MAX_STREAM_BACKLOG = 100;

const isUnmarkedEdgeEnv = (): boolean => {
  const g = globalThis as any;
  return getNodeEnv() === undefined &&
    (!g.process || typeof g.EdgeRuntime === 'string' || g.navigator?.userAgent === 'Cloudflare-Workers');
};

const percentile = (sorted: number[], p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
};

const renderDevtoolsHtml = (basePath: string, allowReplay: boolean): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>BareJS DevTools</title>
<style>
  :root { --bg:#0b0d12; --panel:#131722; --border:#23293a; --text:#e6edf3; --muted:#8b949e; --accent:#38bdf8; --ok:#22c55e; --warn:#f59e0b; --err:#ef4444; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:ui-sans-serif,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); font-size:13px; }
  header { display:flex; align-items:center; justify-content:space-between; padding:12px 18px; border-bottom:1px solid var(--border); background:var(--panel); }
  header h1 { margin:0; font-size:15px; display:flex; align-items:center; gap:8px; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--ok); display:inline-block; }
  .btn { background:#1e2638; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:5px 10px; cursor:pointer; font-size:12px; }
  .btn:hover { border-color:var(--accent); }
  main { display:grid; grid-template-columns:1.4fr 1fr; gap:14px; padding:14px; max-width:1440px; margin:0 auto; }
  .card { background:var(--panel); border:1px solid var(--border); border-radius:10px; overflow:hidden; }
  .card h2 { margin:0; padding:10px 14px; font-size:13px; border-bottom:1px solid var(--border); display:flex; justify-content:space-between; align-items:center; }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:7px 12px; border-bottom:1px solid var(--border); font-family:ui-monospace,monospace; font-size:12px; }
  th { color:var(--muted); font-weight:500; }
  tr.row { cursor:pointer; }
  tr.row:hover { background:#192030; }
  .m { font-weight:700; color:var(--accent); }
  .s2 { color:var(--ok); } .s4 { color:var(--warn); } .s5 { color:var(--err); }
  pre { margin:0; padding:12px; overflow:auto; font-size:12px; color:#cbd5e1; max-height:260px; }
  .muted { color:var(--muted); }
  @media (max-width: 900px) { main { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header>
  <h1><span class="dot"></span> BareJS DevTools <span class="muted" id="stats"></span></h1>
  <div style="display:flex;gap:8px;">
    <button class="btn" onclick="refresh()">Refresh</button>
    <button class="btn" onclick="clearAll()">Clear</button>
  </div>
</header>
<main>
  <section class="card">
    <h2><span>Live Request Waterfall</span><span class="muted" id="reqCount">0</span></h2>
    <div style="max-height:480px;overflow:auto;">
      <table><thead><tr><th>Method</th><th>Path</th><th>Status</th><th>Latency</th><th></th></tr></thead><tbody id="reqs"></tbody></table>
    </div>
  </section>
  <div style="display:flex;flex-direction:column;gap:14px;">
    <section class="card">
      <h2><span>Route Latency (p50 / p95 / p99)</span></h2>
      <div style="max-height:220px;overflow:auto;">
        <table><thead><tr><th>Route</th><th>Hits</th><th>p50</th><th>p95</th><th>p99</th></tr></thead><tbody id="metrics"></tbody></table>
      </div>
    </section>
    <section class="card">
      <h2><span>Inspector</span><span id="inspTitle" class="muted">Select a request</span></h2>
      <pre id="inspector">Click any request row to inspect headers & timing.</pre>
    </section>
  </div>
</main>
<script>
const BASE = ${JSON.stringify(basePath)};
const ALLOW_REPLAY = ${JSON.stringify(allowReplay)};
let state = { requests: [], metrics: [] };
function cls(s){ return s>=500?'s5':s>=400?'s4':'s2'; }
function esc(s){ return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function render(){
  document.getElementById('reqCount').textContent = state.requests.length + ' reqs';
  document.getElementById('reqs').innerHTML = state.requests.slice().reverse().map(r =>
    '<tr class="row" onclick="inspect('+r.id+')"><td class="m">'+esc(r.method)+'</td><td>'+esc(r.path)+'</td><td class="'+cls(r.status)+'">'+r.status+'</td><td>'+r.durationMs.toFixed(2)+' ms</td><td>'+(ALLOW_REPLAY?'<button class="btn" onclick="event.stopPropagation();replay('+r.id+')">Replay</button>':'')+'</td></tr>'
  ).join('');
  document.getElementById('metrics').innerHTML = state.metrics.map(m =>
    '<tr><td>'+esc(m.route)+'</td><td>'+m.count+'</td><td>'+m.p50+'ms</td><td>'+m.p95+'ms</td><td>'+m.p99+'ms</td></tr>'
  ).join('');
}
function inspect(id){
  const r = state.requests.find(x => x.id === id);
  if (!r) return;
  document.getElementById('inspTitle').textContent = r.method + ' ' + r.path + ' (' + r.status + ')';
  document.getElementById('inspector').textContent = JSON.stringify(r, null, 2);
}
async function replay(id){
  const r = state.requests.find(x => x.id === id);
  if (!r) return;
  await fetch(BASE + '/api/replay', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ method: r.method, path: r.path }) });
}
async function clearAll(){
  await fetch(BASE + '/api/clear', { method:'POST' });
  await refresh();
}
async function refresh(){
  const res = await fetch(BASE + '/api/state');
  state = await res.json();
  render();
}
refresh();
const es = new EventSource(BASE + '/stream');
es.onmessage = () => refresh();
</script>
</body>
</html>`;

/**
 * Zero-dependency Live Visual DevTools & Route Latency Profiler plugin for BareJS.
 * Auto-disabled when `NODE_ENV === 'production'` unless `enabled: true` is explicitly passed.
 * Zero bytes in core/edge bundles when not imported.
 */
export const devtools = (options: DevtoolsOptions = {}): { name: string; seed: string; install(app: any): void } => {
  const basePath = ('/' + (options.path ?? '/__bare')).replace(/\/+/g, '/').replace(/\/$/, '') || '/__bare';
  const maxEntries = Math.max(10, options.maxEntries ?? 200);
  checkLimits('devtools()', { maxEntries });
  const shareId = sharedId('devtools', undefined, devtools, [basePath, maxEntries]);
  const allowReplay = options.allowReplay ?? true;
  const show = new Set(options.showHeaders?.map((h) => h.toLowerCase()));
  const redact = new Set([...DEFAULT_REDACT, ...(options.redactHeaders ?? [])].map((h) => h.toLowerCase()));

  return {
    name: 'barejs-devtools',
    seed: basePath,
    install(app: any) {
      const isEnabled = options.enabled ?? !(isProdEnv() || isUnmarkedEdgeEnv());
      if (!isEnabled) return;

      const ALLOWED_REPLAY_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
      const fullBase = (app.prefix ? `${app.prefix}${basePath}` : basePath).replace(/\/+/g, '/').replace(/\/$/, '') || '/__bare';
      const entries: DevtoolsEntry[] = [];
      const latencies = new Map<string, number[]>();
      const subscribers = new Set<(entry: DevtoolsEntry) => void>();
      let seq = 0;

      const redactHeadersObj = (headers: Headers): Record<string, string> => {
        const out: Record<string, string> = {};
        headers.forEach((v, k) => {
          const lower = k.toLowerCase();
          out[lower] = !redact.has(lower) && (isHarmlessHeader(lower) || KNOWN_RESPONSE_HEADER.test(lower) || show.has(lower)) ? v : '[REDACTED]';
        });
        return out;
      };

      const buildMetrics = () => {
        const out: Array<{ route: string; count: number; p50: number; p95: number; p99: number }> = [];
        for (const [route, times] of latencies) {
          const sorted = times.slice().sort((a, b) => a - b);
          out.push({
            route,
            count: sorted.length,
            p50: percentile(sorted, 50),
            p95: percentile(sorted, 95),
            p99: percentile(sorted, 99)
          });
        }
        return out;
      };

      /** Under `listenCluster()` every worker records the requests of all, because any of them may serve the page. */
      const record = (entry: DevtoolsEntry): void => {
        entry.id = ++seq;
        entries.push(entry);
        if (entries.length > maxEntries) entries.shift();

        const routeKey = `${entry.method} ${entry.path}`;
        let arr = latencies.get(routeKey);
        if (arr) {
          latencies.delete(routeKey);
        } else {
          if (latencies.size >= maxEntries) {
            const oldestKey = latencies.keys().next().value;
            if (oldestKey !== undefined) latencies.delete(oldestKey);
          }
          arr = [];
        }
        latencies.set(routeKey, arr);
        arr.push(entry.durationMs);
        if (arr.length > maxEntries) arr.shift();

        for (const sub of subscribers) {
          try { sub(entry); } catch {}
        }
      };
      const clear = () => {
        entries.length = 0;
        latencies.clear();
      };
      clusterLink()?.on(`devtools:${shareId}`, (entry?: DevtoolsEntry) => (entry ? record(entry) : clear()));

      const reqStarts = new WeakMap<Request, number>();
      if (typeof app.onRequest === 'function') {
        app.onRequest((reqOrCtx: any) => {
          const req: Request = reqOrCtx?.req ?? reqOrCtx;
          if (!req?.url) return;
          reqStarts.set(req, performance.now());
        });
      }

      if (typeof app.onResponse === 'function') {
        app.onResponse((reqOrCtx: any, res: Response, durationMs?: number) => {
          const req: Request = reqOrCtx?.req ?? reqOrCtx;
          if (!req?.url) return;
          const started = reqStarts.get(req);
          if (started !== undefined) reqStarts.delete(req);
          const url = req.url;
          const pStart = url.indexOf('/', 8);
          const qStart = pStart === -1 ? -1 : url.indexOf('?', pStart);
          const pathname = pStart === -1 ? '/' : (qStart === -1 ? url.slice(pStart) : url.slice(pStart, qStart));
          if (pathname === fullBase || pathname.startsWith(fullBase + '/')) return;

          const effectiveDuration = durationMs ?? (started !== undefined ? performance.now() - started : 0);
          const entry: DevtoolsEntry = {
            id: 0,
            timestamp: new Date().toISOString(),
            method: req.method,
            path: pathname,
            status: res.status,
            durationMs: Number(effectiveDuration.toFixed(3)),
            reqHeaders: redactHeadersObj(req.headers),
            resHeaders: redactHeadersObj(res.headers)
          };

          record(entry);
          clusterLink()?.cast('broadcast', [`devtools:${shareId}`, [entry]]);
        });
      }

      const html = renderDevtoolsHtml(fullBase, allowReplay);
      const checkHost = (ctx: Context): Response | null =>
        isUnknownHost(ctx.req, options.allowedHosts)
          ? ctx.problem(403, 'DevTools is not open to this host name. Add it to `allowedHosts` in devtools().')
          : null;
      app.get(basePath, (ctx: Context) => checkHost(ctx) ?? new Response(html, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
      }));

      app.get(`${basePath}/api/state`, (ctx: Context) => {
        const denied = checkHost(ctx);
        if (denied) return denied;
        const rawRoutes =
          typeof app.listRoutes === 'function'
            ? app.listRoutes()
            : (Array.isArray(app.routes) ? app.routes : []);
        return Response.json({
          routes: rawRoutes
            .filter((r: any) => !String(r.path).startsWith(fullBase))
            .map((r: any) => ({ method: r.method, path: r.path || '/' })),
          metrics: buildMetrics(),
          requests: entries
        });
      });

      const checkSameOrigin = (ctx: Context): Response | null => {
        const denied = checkHost(ctx);
        if (denied) return denied;
        const fetchSite = ctx.req.headers.get('sec-fetch-site')?.trim().toLowerCase();
        if (fetchSite === 'cross-site') {
          return ctx.problem(403, 'Cross-site request to DevTools endpoint blocked');
        }
        const origin = ctx.req.headers.get('origin')?.trim();
        if (origin) {
          if (origin === 'null') {
            return ctx.problem(403, 'Cross-origin request to DevTools endpoint blocked');
          }
          try {
            const originUrl = new URL(origin);
            const reqUrl = new URL(ctx.req.url);
            const hostHdr = ctx.req.headers.get('host')?.trim().toLowerCase();
            if (hostHdr) {
              if (originUrl.host.toLowerCase() !== hostHdr) {
                return ctx.problem(403, 'Cross-origin request to DevTools endpoint blocked');
              }
            } else if (originUrl.origin.toLowerCase() !== reqUrl.origin.toLowerCase()) {
              return ctx.problem(403, 'Cross-origin request to DevTools endpoint blocked');
            }
          } catch {
            return ctx.problem(403, 'Invalid Origin header');
          }
        }
        return null;
      };

      app.post(`${basePath}/api/clear`, (ctx: Context) => {
        const denied = checkSameOrigin(ctx);
        if (denied) return denied;
        clear();
        clusterLink()?.cast('broadcast', [`devtools:${shareId}`, []]);
        return Response.json({ cleared: true });
      });

      if (allowReplay) {
        app.post(`${basePath}/api/replay`, async (ctx: Context) => {
          const denied = checkSameOrigin(ctx);
          if (denied) return denied;
          const body = await ctx.jsonBody();
          const method = typeof body?.method === 'string' ? body.method.toUpperCase() : 'GET';
          if (!ALLOWED_REPLAY_METHODS.has(method)) {
            return ctx.problem(400, 'Unsupported replay HTTP method');
          }
          const path = body?.path;
          // SSRF & CRLF guard: require non-empty relative path starting with '/', never '//', control chars, backslashes, or DevTools self-target
          if (
            typeof path !== 'string' ||
            path.length === 0 ||
            !path.startsWith('/') ||
            path.startsWith('//') ||
            /[\\\r\n\x00-\x1f\x7f]/.test(path)
          ) {
            return ctx.problem(400, 'Replay path must be a relative path starting with /');
          }
          let resolvedUrl: URL;
          try {
            resolvedUrl = new URL(`http://localhost${path}`);
          } catch {
            return ctx.problem(400, 'Replay path must be a relative path starting with /');
          }
          if (resolvedUrl.origin !== 'http://localhost') {
            return ctx.problem(400, 'Replay path must be a relative path starting with /');
          }
          let decodedPathname: string;
          try {
            decodedPathname = decodeURIComponent(resolvedUrl.pathname);
          } catch {
            return ctx.problem(400, 'Invalid percent-encoding in replay path');
          }
          if (/[\\\r\n\x00-\x1f\x7f]/.test(decodedPathname)) {
            return ctx.problem(400, 'Replay path contains invalid characters');
          }
          let canonicalDecoded: string;
          try {
            canonicalDecoded = new URL(`http://localhost${decodedPathname.startsWith('/') ? decodedPathname : '/' + decodedPathname}`).pathname;
          } catch {
            return ctx.problem(400, 'Replay path must be a relative path starting with /');
          }
          const cleanPath = (canonicalDecoded.replace(/\/+/g, '/').replace(/\/$/, '') || '/').toLowerCase();
          const baseLower = fullBase.toLowerCase();
          if (cleanPath === baseLower || cleanPath.startsWith(baseLower + '/')) {
            return ctx.problem(400, 'Replay cannot target DevTools endpoints');
          }
          const res: Response = await app.fetch(
            new Request(resolvedUrl.href, { method }),
            // Without the peer address a replay would look like it came from 127.0.0.1
            (ctx as any).env ?? (ctx as any)._peerIp,
            (ctx as any).executionCtx
          );
          return Response.json({ replayed: true, status: res.status });
        });
      }

      app.get(`${basePath}/stream`, (ctx: Context) => {
        const denied = checkHost(ctx);
        if (denied) return denied;
        const encoder = new TextEncoder();
        const signal = ctx.req.signal;
        let onEntry: ((e: DevtoolsEntry) => void) | null = null;
        let onAbort: (() => void) | null = null;
        const cleanup = () => {
          if (onEntry) {
            subscribers.delete(onEntry);
            onEntry = null;
          }
          if (onAbort && signal) {
            signal.removeEventListener('abort', onAbort);
            onAbort = null;
          }
        };
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (signal?.aborted) {
              try { controller.close(); } catch {}
              return;
            }
            controller.enqueue(encoder.encode(': connected\n\n'));
            onEntry = (entry) => {
              if ((controller.desiredSize ?? 0) <= -MAX_STREAM_BACKLOG) return;
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(entry)}\n\n`));
              } catch {
                cleanup();
              }
            };
            subscribers.add(onEntry);
            if (signal) {
              onAbort = () => {
                cleanup();
                try { controller.close(); } catch {}
              };
              signal.addEventListener('abort', onAbort, { once: true });
            }
          },
          cancel() {
            cleanup();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform'
          }
        });
      });
    }
  };
};
