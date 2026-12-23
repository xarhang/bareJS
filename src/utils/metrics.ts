/**
 * Zero-dependency Prometheus `/metrics` exposition plugin with latency histograms and custom counters/gauges.
 *
 * @module
 */

/** Configuration and type contract for `MetricsOptions`. */
export interface MetricsOptions {
  /** Endpoint path for Prometheus exposition format (default: `'/metrics'`). */
  path?: string;
  /** Metric name prefix (default: `'barejs_'`). */
  prefix?: string;
  /** Histogram latency buckets in seconds (default: `[0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]`). */
  buckets?: number[];
  /** Maximum distinct normalized route labels to prevent cardinality explosion (default: `200`). */
  maxRoutes?: number;
}

const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

const escapeLabel = (v: string | number): string =>
  String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r');

const escapeHelp = (s: string): string =>
  String(s).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r');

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

  const reqCounts = new Map<string, number>();
  const histCounts = new Map<string, { buckets: number[]; sum: number; count: number }>();
  const customCounters = new Map<string, { help: string; values: Map<string, number> }>();
  const customGauges = new Map<string, { help: string; values: Map<string, number> }>();
  const knownRoutes = new Set<string>();
  let inFlight = 0;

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

  const renderText = (): string => {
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

      if (typeof app.onRequest === 'function') {
        app.onRequest((reqOrCtx: any) => {
          const req: Request = reqOrCtx?.req ?? reqOrCtx;
          if (!req?.url) return;
          const norm = normalizePath(req.url);
          if (norm !== fullEndpoint && !trackedInFlight.has(req)) {
            trackedInFlight.add(req);
            startTimes.set(req, performance.now());
            inFlight++;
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

          if (!knownRoutes.has(norm)) {
            if (knownRoutes.size < maxRoutes) knownRoutes.add(norm);
            else norm = '/__other__';
          }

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

      app.get(endpoint, () => new Response(renderText(), {
        status: 200,
        headers: {
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store'
        }
      }));
    }
  };
};
