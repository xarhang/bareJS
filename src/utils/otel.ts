/**
 * Zero-dependency OpenTelemetry OTLP/HTTP JSON (`v1/traces`) batch exporter and tracing middleware.
 *
 * @module
 */

import { tracing, type TracingSpan } from './tracing';
import { timerMs } from '../core/clock';

/** Configuration and type contract for `OtlpExporterOptions`. */
export interface OtlpExporterOptions {
  /** OTLP/HTTP JSON traces endpoint (e.g. `'https://otlp-gateway.grafana.net/otlp/v1/traces'`). */
  url: string;
  /** Service name reported in `resource.attributes["service.name"]` (default: `'barejs-service'`). */
  serviceName?: string;
  /** Optional service version (`service.version`). */
  serviceVersion?: string;
  /** Optional HTTP headers (e.g. `{ Authorization: 'Bearer ...' }` or `{ 'x-honeycomb-team': '...' }`). */
  headers?: Record<string, string>;
  /** Spans that start an export (default: `32`). While exports are slow, up to 2048 spans wait and newer ones are dropped. */
  batchSize?: number;
  /** Periodic flush interval in ms (default: `5000`; set `0` to flush on every batchSize/manual flush). */
  flushIntervalMs?: number;
  /** Optional custom fetch implementation (useful for testing or custom transports). */
  fetchImpl?: typeof fetch;
  /** Optional error callback when OTLP export fails. */
  onError?: (err: unknown) => void;
}

/** Configuration and type contract for `OtlpExporter`. */
export interface OtlpExporter {
  /** Push a BareJS `TracingSpan` into the OTLP batch buffer. */
  record(span: TracingSpan): void;
  /** Sends all buffered spans to the OTLP endpoint, and waits for the exports that run already. `false` when one failed. */
  flush(): Promise<boolean>;
  /** Stop the periodic flush timer and flush remaining spans. */
  stop(): Promise<void>;
  /** Number of spans currently buffered. */
  readonly buffered: number;
}

/** Automatic exports that may run at the same time. */
const MAX_EXPORTS = 4;
/** Spans kept while the collector is slow or down (or `batchSize` when larger). Newer spans are dropped. */
const MAX_BUFFERED = 2048;
const EXPORT_TIMEOUT_MS = 10_000;
const MAX_PATH_CHARS = 1024;

interface BufferedSpan {
  span: TracingSpan;
  endTimeMs: number;
}

function toOtlpPayload(entries: BufferedSpan[], serviceName: string, serviceVersion?: string) {
  const resourceAttrs: Array<{ key: string; value: { stringValue: string } }> = [
    { key: 'service.name', value: { stringValue: serviceName } }
  ];
  if (serviceVersion) {
    resourceAttrs.push({ key: 'service.version', value: { stringValue: serviceVersion } });
  }

  return {
    resourceSpans: [
      {
        resource: { attributes: resourceAttrs },
        scopeSpans: [
          {
            scope: { name: 'barejs/otel', version: '1.0.0' },
            spans: entries.map(({ span: s, endTimeMs }) => {
              const safeEndMs = Math.max(0, Number.isFinite(endTimeMs) ? endTimeMs : 0);
              const wholeMs = Math.floor(safeEndMs);
              const fracNs = Math.round((safeEndMs - wholeMs) * 1_000_000);
              const endNsBig = BigInt(wholeMs) * 1_000_000n + BigInt(fracNs);
              const durNsBig = BigInt(Math.max(0, Math.round((Number.isFinite(s.durationMs) ? s.durationMs : 0) * 1_000_000)));
              const startNsBig = endNsBig > durNsBig ? endNsBig - durNsBig : 0n;
              const startNs = startNsBig.toString();
              const endNs = endNsBig.toString();
              return {
                traceId: s.traceId,
                spanId: s.spanId,
                ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
                name: `${s.method} ${s.path}`,
                kind: 2, // SPAN_KIND_SERVER
                startTimeUnixNano: startNs,
                endTimeUnixNano: endNs,
                attributes: [
                  { key: 'http.request.method', value: { stringValue: s.method } },
                  { key: 'url.path', value: { stringValue: s.path } },
                  { key: 'http.response.status_code', value: { intValue: String(s.status) } }
                ],
                status: {
                  code: s.status >= 500 ? 2 : 1 // ERROR : OK
                }
              };
            })
          }
        ]
      }
    ]
  };
}

/**
 * Zero-dependency OTLP/HTTP JSON (`v1/traces`) batch exporter.
 * Works with Grafana Tempo, Datadog, Honeycomb, Jaeger, Axiom, and any OpenTelemetry Collector.
 * Edge-safe & 0 bytes in core when not imported.
 */
export const createOtlpExporter = (options: OtlpExporterOptions): OtlpExporter => {
  const url = options.url;
  const serviceName = options.serviceName ?? 'barejs-service';
  const serviceVersion = options.serviceVersion;
  const headers = options.headers ?? {};
  const batchSize = Math.max(1, options.batchSize ?? 32);
  const flushIntervalMs = options.flushIntervalMs ?? 5000;
  const fetchImpl = options.fetchImpl ?? fetch;
  const onError = options.onError;

  const maxBuffered = Math.max(MAX_BUFFERED, batchSize);

  let buffer: BufferedSpan[] = [];
  /** Exports that have not ended yet. */
  const running = new Set<Promise<boolean>>();
  let dropped = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  /** An `onError` that throws or rejects must not become an unhandled rejection. */
  const report = (err: unknown): void => {
    try {
      const ret: any = onError?.(err);
      if (ret && typeof ret.catch === 'function') ret.catch(() => {});
    } catch {}
  };

  const send = async (batch: BufferedSpan[]): Promise<boolean> => {
    if (dropped > 0) {
      report(new Error(`[BareJS OTLP] Dropped ${dropped} spans: the collector is too slow or down`));
      dropped = 0;
    }
    try {
      const payload = toOtlpPayload(batch, serviceName, serviceVersion);
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS)
      });
      try { await res.body?.cancel(); } catch {}
      if (!res.ok) {
        report(new Error(`[BareJS OTLP] Export failed with HTTP ${res.status}`));
        return false;
      }
      return true;
    } catch (err) {
      report(err);
      return false;
    }
  };

  const startExport = (): void => {
    const batch = buffer;
    buffer = [];
    const done: Promise<boolean> = send(batch).finally(() => {
      running.delete(done);
      flushFullBatch();
    });
    running.add(done);
  };

  const flushFullBatch = (): void => {
    if (buffer.length >= batchSize && running.size < MAX_EXPORTS) startExport();
  };

  /** Also waits for the exports that run already: the process may end right after it. */
  const flush = async (): Promise<boolean> => {
    if (buffer.length > 0) startExport();
    return (await Promise.all(running)).every(Boolean);
  };

  if (flushIntervalMs > 0) {
    timer = setInterval(() => {
      if (buffer.length > 0 && running.size < MAX_EXPORTS) startExport();
    }, timerMs(flushIntervalMs));
    if (typeof (timer as any).unref === 'function') (timer as any).unref();
  }

  return {
    record(span: TracingSpan) {
      if (buffer.length >= maxBuffered) {
        dropped++;
        return;
      }
      const path = span.path.length > MAX_PATH_CHARS ? span.path.slice(0, MAX_PATH_CHARS) : span.path;
      buffer.push({ span: path === span.path ? span : { ...span, path }, endTimeMs: Date.now() });
      flushFullBatch();
    },
    flush,
    async stop() {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      await flush();
    },
    get buffered() {
      return buffer.length;
    }
  };
};

/** Configuration and type contract for `OtelMiddlewareOptions`. */
export interface OtelMiddlewareOptions extends OtlpExporterOptions {
  /** Also add `traceparent` response header (default: `true`). */
  setResponseHeader?: boolean;
}

/**
 * 1-line OpenTelemetry OTLP/HTTP middleware for BareJS.
 * Automatically propagates W3C `traceparent` and exports spans to your OTLP collector.
 * Exposes `.exporter` (`flush()`, `stop()`) on the returned middleware function.
 */
export const otel = (
  options: OtelMiddlewareOptions
): ((ctx: any, next: any) => Promise<any>) & {
  exporter: OtlpExporter;
  flush: () => Promise<boolean>;
  stop: () => Promise<void>;
} => {
  const exporter = createOtlpExporter(options);
  const mw = tracing({
    exposeTraceparent: options.setResponseHeader ?? true,
    onSpan: (span) => exporter.record(span)
  }) as any;
  mw.exporter = exporter;
  mw.flush = () => exporter.flush();
  mw.stop = () => exporter.stop();
  return mw as ReturnType<typeof tracing> & {
    exporter: OtlpExporter;
    flush: () => Promise<boolean>;
    stop: () => Promise<void>;
  };
};
