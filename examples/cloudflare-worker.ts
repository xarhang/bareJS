/**
 * Cloudflare Workers / Vercel Edge / Deno Deploy Example (Zero node:* imports)
 * Deploy with: wrangler deploy examples/cloudflare-worker.ts
 */
import { BareJS, cors, securityHeaders, tracing } from 'barejs/edge';
import { cache } from 'barejs/cache';
import { etag } from 'barejs/etag';

interface Env {
  API_KEY: string;
}

const app = new BareJS<Env>()
  .use(securityHeaders(), cors({ origin: '*' }), tracing())
  .get('/health', () => ({ ok: true, runtime: 'edge' }))
  .get(
    '/v1/config',
    cache({ cacheControl: 'public, max-age=60, stale-while-revalidate=30', vary: 'Accept-Encoding' }),
    etag(),
    (ctx) => ({
      region: ctx.req.headers.get('cf-ipcountry') ?? 'unknown',
      hasKey: Boolean(ctx.env?.API_KEY)
    })
  );

export default app;
