/**
 * Zero-dependency Prometheus `/metrics` exposition plugin with latency histograms and custom counters/gauges.
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { clusterLink, sharedId } from '../core/cluster-link';

/** What `/metrics` shows. */
interface MetricsState {
  inFlight: number;
  reqCounts: Map<string, number>;
  histCounts: Map<string, { buckets: number[]; sum: number; count: number }>;
  customCounters: Map<string, { help: string; values: Map<string, number> }>;
  customGauges: Map<string, { help: string; values: Map<string, number> }>;
}

/** What a worker of `listenCluster()` tells the main process: numbers that it adds up, and the rest. */
interface WorkerMetrics {
  /** JSON of `['r' | 'h' | 'c', name, labels]` -> numbers that only go up. */
  sums: Record<string, number[]>;
  now: { inFlight: number; help: Record<string, string>; gauges: Array<[name: string, help: string, values: Array<[string, number]>]> };
}

/** Configuration and type contract for `MetricsOptions`. */
export interface MetricsOptions {
  /** Endpoint path for Prometheus exposition format (default: `'/metrics'`). */
  path?: string;
  /** Metric name prefix (default: `'barejs_'`). */
  prefix?: string;
  /** Histogram latency buckets in seconds (default: `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]`). */
  buckets?: number[];
  /**
   * Maximum distinct path labels besides the registered route paths (default: `200`). Unregistered paths that answer
   * `404`, very long ones, and everything over the limit are counted as `/__other__`.
   */
  maxRoutes?: number;
}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

// The format has no escape for \r, and readers that take it as the end of a line would see a forged metric: it is written as
// the two characters "\\" and "r".
const escapeLabel = (v: string | number): string =>
  String(v).replace(/\r/g, '\\r').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

const escapeHelp = (s: string): string =>
  String(s).replace(/\r/g, '\\r').replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

const sanitizeMetricName = (name: string): string => {
  const cleaned = String(name).replace(/[^a-zA-Z0-9_:]/g, '_');
  if (!cleaned) return '_';
  return /^[a-zA-Z_:]/.test(cleaned) ? cleaned : `_${cleaned}`;
};

const sanitizeLabelKey = (key: string): string => {
  const cleaned = String(key).replace(/[^a-zA-Z0-9_]/g, '_');
  if (!cleaned) return '_';
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `_${cleaned}`;
};

const STANDARD_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT', 'TRACE']);

/** Longer paths are not worth a label: every label is repeated about 15 times in each scrape. */
const MAX_PATH_LABEL = 200;

const normalizePath = (url: string): string => {
  const pStart = url.indexOf('/', 8);
  if (pStart === -1) return '/';
  let end = url.length;
  const qStart = url.indexOf('?', pStart);
  const hStart = url.indexOf('#', pStart);
  if (qStart !== -1 && qStart < end) end = qStart;
  if (hStart !== -1 && hStart < end) end = hStart;
  let raw = url.slice(pStart, end).replace(/\/+/g, '/');
  if (raw.length > 1 && raw.endsWith('/')) raw = raw.slice(0, -1);
  if (!raw) raw = '/';
  // Collapse UUIDs and numeric IDs to prevent high-cardinality label blow-up
  return raw
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, '/:uuid')
    .replace(/\/\d+(?=\/|$)/g, '/:id');
};

/**
 * Zero-dependency Prometheus `/metrics` exporter plugin for BareJS.
 * Tracks `http_requests_total`, `http_requests_in_flight`, and `http_request_duration_seconds` histograms
 * with automatic ID/UUID path normalization to prevent label cardinality explosions.
 *
 * Under `listenCluster()`, counters and histograms are the sum of all workers, and custom gauges have a `worker` label.
 */
export const metrics = (pathOrOptions: string | MetricsOptions = {}): {
  name: string;
  seed: string;
  incCounter(name: string, help: string, labels?: Record<string, string | number>, value?: number): void;
  setGauge(name: string, help: string, value: number, labels?: Record<string, string | number>): void;
  install(app: any): void;
} => {
  const options: MetricsOptions = typeof pathOrOptions === 'string' ? { path: pathOrOptions } : pathOrOptions;
  const endpoint = ('/' + (options.path ?? '/metrics')).replace(/\/+/g, '/').replace(/\/$/, '') || '/metrics';
  const explicitPrefix = options.prefix !== undefined ? (options.prefix === '' ? '' : sanitizeMetricName(options.prefix)) : undefined;
  const prefix = explicitPrefix ?? 'barejs_';
  const buckets = (options.buckets ?? DEFAULT_BUCKETS).slice().sort((a, b) => a - b);
  const maxRoutes = Math.max(10, options.maxRoutes ?? 200);
  checkLimits('metrics()', { maxRoutes });

  const reqCounts = new Map<string, number>();
  const histCounts = new Map<string, { buckets: number[]; sum: number; count: number }>();
  const customCounters = new Map<string, { help: string; values: Map<string, number> }>();
  const customGauges = new Map<string, { help: string; values: Map<string, number> }>();
  const knownRoutes = new Set<string>();
  let dynamicRoutes = 0;
  let inFlight = 0;

  const shareId = sharedId('metrics', undefined, metrics, [endpoint, prefix, buckets]);
  clusterLink()?.on(`metrics:${shareId}`, (): WorkerMetrics => {
    const sums: Record<string, number[]> = {};
    const help: Record<string, string> = {};
    for (const [k, n] of reqCounts) sums[JSON.stringify(['r', '', k])] = [n];
    for (const [k, h] of histCounts) sums[JSON.stringify(['h', '', k])] = [...h.buckets, h.sum, h.count];
    for (const [name, c] of customCounters) {
      help[name] = c.help;
      for (const [labels, n] of c.values) sums[JSON.stringify(['c', name, labels])] = [n];
    }
    return { sums, now: { inFlight, help, gauges: Array.from(customGauges, ([name, g]) => [name, g.help, [...g.values]]) } };
  });

  /** Adds a label for the worker, because the sum of a gauge such as a temperature has no meaning. */
  const withWorker = (labels: string, slot: number): string => {
    const label = `${/[{,]worker="/.test(labels) ? 'bare_worker' : 'worker'}="${slot}"`;
    return labels ? `${labels.slice(0, -1)},${label}}` : `{${label}}`;
  };

  /** The metrics of all workers of `listenCluster()`. */
  const mergeWorkers = ({ sums, workers }: { sums: Record<string, number[]>; workers: Array<[slot: number, now: WorkerMetrics['now']]> }): MetricsState => {
    const all: MetricsState = { inFlight: 0, reqCounts: new Map(), histCounts: new Map(), customCounters: new Map(), customGauges: new Map() };
    const helpOf = new Map<string, string>();
    for (const [slot, now] of workers) {
      all.inFlight += now.inFlight;
      for (const name in now.help) helpOf.set(name, now.help[name]!);
      for (const [name, help, values] of now.gauges) {
        let g = all.customGauges.get(name);
        if (!g) all.customGauges.set(name, (g = { help, values: new Map() }));
        for (const [labels, value] of values) g.values.set(withWorker(labels, slot), value);
      }
    }
    for (const id in sums) {
      const [kind, name, labels] = JSON.parse(id) as [string, string, string];
      const n = sums[id]!;
      if (kind === 'r') all.reqCounts.set(labels, n[0]!);
      else if (kind === 'h') all.histCounts.set(labels, { buckets: n.slice(0, -2), sum: n[n.length - 2]!, count: n[n.length - 1]! });
      else {
        let c = all.customCounters.get(name);
        if (!c) all.customCounters.set(name, (c = { help: helpOf.get(name) ?? '', values: new Map() }));
        c.values.set(labels, n[0]!);
      }
    }
    return all;
  };

  const formatLabels = (labels?: Record<string, string | number>): string => {
    if (!labels) return '';
    const keys = Object.keys(labels);
    if (keys.length === 0) return '';
    const dedup = new Map<string, string | number>();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      dedup.set(sanitizeLabelKey(k), labels[k]!);
    }
    const entries = Array.from(dedup.entries());
    entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    return `{${entries.map(([k, v]) => `${k}="${escapeLabel(v)}"`).join(',')}}`;
  };

  const renderText = ({ inFlight, reqCounts, histCounts, customCounters, customGauges }: MetricsState): string => {
    const lines: string[] = [];

    lines.push(`# HELP ${prefix}http_requests_in_flight Current number of in-flight HTTP requests`);
    lines.push(`# TYPE ${prefix}http_requests_in_flight gauge`);
    lines.push(`${prefix}http_requests_in_flight ${inFlight}`);

    lines.push(`# HELP ${prefix}http_requests_total Total number of HTTP requests`);
    lines.push(`# TYPE ${prefix}http_requests_total counter`);
    for (const [k, count] of reqCounts) {
      lines.push(`${prefix}http_requests_total{${k}} ${count}`);
    }

    lines.push(`# HELP ${prefix}http_request_duration_seconds HTTP request duration in seconds`);
    lines.push(`# TYPE ${prefix}http_request_duration_seconds histogram`);
    for (const [k, h] of histCounts) {
      for (let i = 0; i < buckets.length; i++) {
        lines.push(`${prefix}http_request_duration_seconds_bucket{${k},le="${buckets[i]}"} ${h.buckets[i]}`);
      }
      lines.push(`${prefix}http_request_duration_seconds_bucket{${k},le="+Inf"} ${h.count}`);
      lines.push(`${prefix}http_request_duration_seconds_sum{${k}} ${h.sum.toFixed(6)}`);
      lines.push(`${prefix}http_request_duration_seconds_count{${k}} ${h.count}`);
    }

    for (const [name, c] of customCounters) {
      lines.push(`# HELP ${name} ${escapeHelp(c.help)}`);
      lines.push(`# TYPE ${name} counter`);
      for (const [lbl, val] of c.values) lines.push(`${name}${lbl} ${val}`);
    }

    for (const [name, g] of customGauges) {
      lines.push(`# HELP ${name} ${escapeHelp(g.help)}`);
      lines.push(`# TYPE ${name} gauge`);
      for (const [lbl, val] of g.values) lines.push(`${name}${lbl} ${val}`);
    }

    return lines.join('\n') + '\n';
  };

  const qualifyCustom = (name: string): string => {
    const raw = explicitPrefix && !name.startsWith(explicitPrefix) ? `${explicitPrefix}${name}` : name;
    return sanitizeMetricName(raw);
  };

  return {
    name: 'barejs-metrics',
    seed: endpoint,

    incCounter(name: string, help: string, labels?: Record<string, string | number>, value: number = 1) {
      const fullName = qualifyCustom(name);
      let c = customCounters.get(fullName);
      if (!c) {
        c = { help, values: new Map() };
        customCounters.set(fullName, c);
      }
      const lbl = formatLabels(labels);
      c.values.set(lbl, (c.values.get(lbl) ?? 0) + value);
    },

    setGauge(name: string, help: string, value: number, labels?: Record<string, string | number>) {
      const fullName = qualifyCustom(name);
      let g = customGauges.get(fullName);
      if (!g) {
        g = { help, values: new Map() };
        customGauges.set(fullName, g);
      }
      g.values.set(formatLabels(labels), value);
    },

    install(app: any) {
      const fullEndpoint = (app.prefix ? `${app.prefix}${endpoint}` : endpoint).replace(/\/+/g, '/').replace(/\/$/, '') || '/metrics';
      const trackedInFlight = new WeakSet<Request>();
      const startTimes = new WeakMap<Request, number>();
      let registered: Set<string> | undefined;
      const isRegistered = (path: string): boolean => {
        registered ??= new Set(typeof app.listRoutes === 'function' ? app.listRoutes().map((r: any) => String(r.path || '/')) : []);
        return registered.has(path);
      };
      const hasLabel = (path: string, status: number): boolean => {
        if (knownRoutes.has(path)) return true;
        if (!isRegistered(path)) {
          if (status === 404 || path.length > MAX_PATH_LABEL || dynamicRoutes >= maxRoutes) return false;
          dynamicRoutes++;
        }
        knownRoutes.add(path);
        return true;
      };

      if (typeof app.onRequest === 'function') {
        app.onRequest((reqOrCtx: any) => {
          const req: Request = reqOrCtx?.req ?? reqOrCtx;
          if (!req?.url) return;
          // An accepted WebSocket upgrade has no response, so it would stay in flight forever. On BareEdge, which passes its
          // context, it has one, and reading the header there would make `cache()` store nothing.
          if (req === reqOrCtx && req.method === 'GET' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') return;
          const norm = normalizePath(req.url);
          if (norm !== fullEndpoint && !trackedInFlight.has(req)) {
            trackedInFlight.add(req);
            startTimes.set(req, performance.now());
            inFlight++;
            // Cloudflare Workers stops the handler when the client leaves, and `onResponse()` never runs
            if (req !== reqOrCtx) req.signal?.addEventListener('abort', () => {
              if (trackedInFlight.delete(req)) inFlight = Math.max(0, inFlight - 1);
            }, { once: true });
          }
        });
      }

      if (typeof app.onResponse === 'function') {
        app.onResponse((reqOrCtx: any, res: Response, durationMs?: number) => {
          const req: Request = reqOrCtx?.req ?? reqOrCtx;
          if (!req?.url) return;
          const t0 = startTimes.get(req);
          if (t0 !== undefined) startTimes.delete(req);
          if (trackedInFlight.delete(req)) {
            inFlight = Math.max(0, inFlight - 1);
          }
          let norm = normalizePath(req.url);
          if (norm === fullEndpoint) return;

          if (!hasLabel(norm, res.status)) norm = '/__other__';

          const rawMethod = typeof req.method === 'string' ? req.method.toUpperCase() : 'OTHER';
          const method = STANDARD_METHODS.has(rawMethod) ? rawMethod : 'OTHER';
          const path = escapeLabel(norm);
          const status = String(res.status);
          const reqKey = `method="${method}",path="${path}",status="${status}"`;
          reqCounts.set(reqKey, (reqCounts.get(reqKey) ?? 0) + 1);

          const histKey = `method="${method}",path="${path}"`;
          let h = histCounts.get(histKey);
          if (!h) {
            h = { buckets: new Array(buckets.length).fill(0), sum: 0, count: 0 };
            histCounts.set(histKey, h);
          }
          const elapsedMs = durationMs !== undefined ? durationMs : (t0 !== undefined ? performance.now() - t0 : 0);
          const sec = Math.max(0, elapsedMs / 1000);
          h.sum += sec;
          h.count++;
          for (let i = 0; i < buckets.length; i++) {
            if (sec <= buckets[i]!) h.buckets[i]!++;
          }
        });
      }

      const respond = (state: MetricsState) => new Response(renderText(state), {
        status: 200,
        headers: {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store'
        }
      });
      app.get(endpoint, () => {
        const own = () => respond({ inFlight, reqCounts, histCounts, customCounters, customGauges });
        const link = clusterLink();
        if (!link) return own();
        // An app that only the main process serves has no numbers from workers
        return link.call('metrics', [shareId]).then((r) => (link.main && r.workers.length === 0 ? own() : respond(mergeWorkers(r))));
      });
    }
  };
};
