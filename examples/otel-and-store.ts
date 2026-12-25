/**
 * BareJS Example: OpenTelemetry OTLP Traces + Prometheus Metrics + Unified BareStore
 * Run: bun run examples/otel-and-store.ts
 */
import { BareJS, rateLimit, idempotency } from '../src/index';
import { cache } from '../src/utils/cache';
import { otel } from '../src/utils/otel';
import { metrics } from '../src/utils/metrics';
import { memoryStore, toRateLimitStore, toCacheStore, toIdempotencyStore } from '../src/utils/store';

const store = memoryStore(); // Swap for sqliteStore(db), upstashStore(...), or d1Store(env.DB)
const otelMw = otel({
  url: process.env.OTLP_URL || 'http://localhost:4318/v1/traces',
  serviceName: 'barejs-demo',
  flushIntervalMs: 5000
});

const app = new BareJS()
  .use(otelMw)
  .use(metrics({ path: '/metrics', prefix: 'demo_' }))
  .use(rateLimit({ max: 100, windowMs: 60_000, store: toRateLimitStore(store) }))
  .get('/catalog', cache({ cache: toCacheStore(store, 60_000), cacheControl: 'public, max-age=60' }), () => ({
    items: ['barejs-core', 'barejs-edge', 'barejs-workflow']
  }))
  .post('/orders', idempotency({ store: toIdempotencyStore(store) }), () => ({ status: 'accepted' }))
  .onStop(() => otelMw.exporter.stop());

app.listen(3000);
