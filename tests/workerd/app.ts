/** The Worker that `run.ts` starts in workerd. It imports the built package, as an app from npm does. */
import {
  BareEdge, basicAuth, bareAuth, circuitBreaker, cors, createToken, csrf, etag, generateOpenAPISpec, healthcheck, html,
  idempotency, logger, rateLimit, revokeToken, securityHeaders, serverTiming, timeout, tracing
} from '../../dist/edge.js';
import { cache } from '../../dist/cache.js';
import { handle } from '../../dist/cloudflare-pages.js';
import { d1Store, kvStore, toIdempotencyStore, toRateLimitStore } from '../../dist/store.js';
import { defineWorkflow } from '../../dist/workflow.js';
import { createMemory, storeMemoryDriver } from '../../dist/memory.js';
import { createQueue } from '../../dist/queue.js';
import { jsx, renderToString, streamResponse, Suspense } from '../../dist/jsx.js';
import { mcp } from '../../dist/mcp.js';
import { metrics } from '../../dist/metrics.js';
import { sendWebhook, signWebhookPayload, verifyWebhook } from '../../dist/webhooks.js';
// Only loaded: code outside a request must not use timers, random values or the network on Workers
import * as agent from '../../dist/agent.js';
import * as ai from '../../dist/ai.js';
import * as client from '../../dist/client.js';
import * as devtools from '../../dist/devtools.js';
import * as otel from '../../dist/otel.js';
import * as ssg from '../../dist/ssg.js';

import { Type } from '@sinclair/typebox';
import { z } from 'zod';

const secret = 'workerd-test-secret-1234567890123456';
const state = { disposed: 0, runs: 0, deferred: 0, waited: 0, cancelled: 0, cached: 0, retries: 0 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const app = new BareEdge<any>();
app.use(metrics('/metrics'));
app.use(mcp({ name: 'workerd', version: '1.0.0' }));

app.get('/', () => 'hello');
app.get('/state', () => state);
app.get('/loaded', () => [agent, ai, client, devtools, otel, ssg].map((m) => Object.keys(m).length > 0));
app.get('/user/:id', (ctx) => ({ id: ctx.params.id, q: ctx.query }));
app.get('/files/*', (ctx) => ctx.params);
app.post('/json', async (ctx) => ctx.jsonBody());
app.post('/form', async (ctx) => {
  const form = await ctx.req.formData();
  const file = form.get('file') as any;
  return { a: form.getAll('a'), file: file && typeof file !== 'string' ? [file.name, await file.text()] : null };
});
app.get('/ip', (ctx) => ({ ip: ctx.ip, cf: Boolean((ctx.req as any).cf) }));
app.get('/error', () => { throw new Error('secret detail'); });
app.get('/error/418', () => { throw Object.assign(new Error('teapot'), { status: 418 }); });
app.get('/problem', (ctx) => ctx.problem(404, 'gone'));
app.get('/redirect', (ctx) => ctx.redirect('/user/1'));
app.get('/bytes', () => new Uint8Array([1, 2, 255]));
app.get('/empty', () => null);
app.get('/html', (ctx) => ctx.html(String(html`<p>${'<script>'}</p>`)));
app.use(healthcheck());
const extended = new BareEdge<any>()
  .derive((ctx) => ({ who: ctx.req.headers.get('x-who') ?? 'nobody', kv: ctx.env.KV, res: { [Symbol.asyncDispose]: async () => { state.disposed++; } } }))
  .macro({ need: { beforeHandle: (ctx, who: string) => (ctx.who === who ? undefined : ctx.status(403).json({ need: who })), resolve: (_ctx, who: string) => ({ checked: who }) } })
  .get('/who', { need: 'me' }, async (ctx) => ({ who: ctx.who, checked: ctx.checked, kv: await ctx.kv.get('missing') }))
  .rpc('/rpc', { who: (_params, ctx) => ctx.who })
  .docs('/docs', { title: 'Extended' });
app.route('/extended', extended);
app.get('/openapi', () => generateOpenAPISpec(app.listRoutes() as any, { title: 't', version: '1' } as any));

app.get('/cookie/set', async (ctx) => {
  await ctx.setCookie('s', 'ລາວ', { secret, secure: true });
  ctx.setCookie('p', '1');
  return { ok: true };
});
app.get('/cookie/get', async (ctx) => ({ s: await ctx.getSignedCookie('s', secret), p: ctx.cookies.p ?? null }));

app.post('/schema/:id', {
  params: Type.Object({ id: Type.Integer() }),
  query: Type.Object({ tag: Type.Optional(Type.Array(Type.Integer())) }),
  body: Type.Object({ name: Type.String({ minLength: 2 }), mail: Type.Optional(Type.String({ format: 'email' })) }),
  response: Type.Object({ id: Type.Integer(), tag: Type.Optional(Type.Array(Type.Integer())), body: Type.Any() }),
  stripUnknown: true
}, (ctx) => ({ id: ctx.params.id, tag: ctx.query.tag, body: ctx.body, password: 'x' }));
app.post('/schema-zod', { body: z.object({ a: z.string().refine(async (s) => s === 'ok') }) }, (ctx) => ctx.body);
app.get('/schema-reply', { response: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } }, (ctx) => ctx.json({ password: 'x' }));
app.get('/openapi-routes', () => generateOpenAPISpec(app.routes, { title: 't' }).paths['/schema/{id}']);

app.get('/gen', async function* () { yield 'a'; await sleep(5); yield { b: 1 }; });
app.get('/stream', (ctx) => {
  let n = 0;
  return new ReadableStream({
    async pull(c) { await sleep(5); c.enqueue(new TextEncoder().encode(`${n++}\n`)); },
    cancel() { state.cancelled++; }
  });
});
app.get('/never', async () => { await new Promise((r) => setTimeout(r, 5_000)); return 'late'; });
app.get('/defer', (ctx) => {
  ctx.defer(async () => { await sleep(5); state.deferred++; });
  ctx.executionCtx.waitUntil(sleep(20).then(() => { state.waited++; }));
  return 'ok';
});

// Replies of fetch() have headers that cannot be changed on Workers
app.get('/proxy/:name', cors({ origin: 'https://a.example' }), securityHeaders(), etag(), async (ctx) => {
  ctx.setCookie('seen', '1');
  return fetch(`${ctx.env.UPSTREAM}/${ctx.params.name}`);
});
app.get('/proxy-plain/:name', (ctx) => fetch(`${ctx.env.UPSTREAM}/${ctx.params.name}`));

const shared = new Response(null, { status: 204 });
app.get('/shared/:who', (ctx) => { ctx.setCookie('who', ctx.params.who!); return shared; });

app.get('/cors', cors({ origin: ['https://a.example'], credentials: true }), () => 'ok');
app.options('/cors', cors({ origin: ['https://a.example'], credentials: true }), () => null);
app.post('/csrf', csrf(), () => 'ok');
app.get('/basic', basicAuth({ user: 'a', pass: 'b' } as any), () => 'in');
app.get('/token', async () => createToken({ sub: 'u1' }, secret));
app.get('/me', bareAuth(secret), (ctx) => ctx.user);
app.get('/logout', async (ctx) => { await revokeToken(ctx.req.headers.get('authorization')!.slice(7)); return 'bye'; });
app.get('/etag', etag(), () => ({ same: true }));
app.get('/timeout', timeout(30), async () => { await sleep(300); return 'late'; });
app.get('/traced', tracing(), serverTiming(), logger(), () => 'ok');
const limited = rateLimit({ max: 2, windowMs: 60_000 });
app.get('/limited', limited, () => 'ok');
app.get('/limited/d1', (ctx, next) => rateLimit({ max: 2, windowMs: 60_000, store: toRateLimitStore(d1(ctx.env)) })(ctx as any, next), () => 'ok');
app.get('/breaker', circuitBreaker({ failureThreshold: 2, resetTimeoutMs: 60_000 } as any), () => { throw new Error('down'); });

// One store for all requests, made by the first: the way the docs show it
let store: ReturnType<typeof d1Store> | undefined;
const d1 = (env: any) => (store ??= d1Store(env.DB));
app.get('/d1/incr/:key', async (ctx) => d1(ctx.env).incr(ctx.params.key!, 60_000));
app.get('/d1/lock/:key/:token', async (ctx) => ({ got: await d1(ctx.env).lock!(ctx.params.key!, ctx.params.token!, 60_000) }));
app.get('/d1/set/:key', async (ctx) => {
  await d1(ctx.env).set(ctx.params.key!, { v: 'ລາວ' });
  return { v: await d1(ctx.env).get(ctx.params.key!), keys: await d1(ctx.env).keys!('') };
});
// Each has its own table, so that many requests arrive while it is being created
const cold = new Map<string, ReturnType<typeof d1Store>>();
app.get('/d1/cold/:table', async (ctx) => {
  const table = ctx.params.table!;
  if (!cold.has(table)) cold.set(table, d1Store(ctx.env.DB, { tableName: table }));
  return cold.get(table)!.incr('n', 60_000);
});
// The table takes 150 ms, so that the first client can leave in the middle
app.get('/d1/slow/:table', async (ctx) => {
  const { DB } = ctx.env as any;
  const table = ctx.params.table!;
  const slow = { prepare: (sql: string) => (/^\s*CREATE TABLE/i.test(sql) ? { bind: () => ({ run: async () => { await sleep(150); return DB.prepare(sql).bind().run(); } }) } : DB.prepare(sql)) };
  if (!cold.has(table)) cold.set(table, d1Store(slow as any, { tableName: table }));
  return cold.get(table)!.incr('n', 60_000);
});
app.get('/kv', async (ctx) => {
  const kv = kvStore(ctx.env.KV);
  await kv.set('a', { n: 1 });
  let refused = false;
  try { toIdempotencyStore(kv); } catch { refused = true; }
  return { value: await kv.get('a'), refused };
});

app.post('/once', idempotency(), async (ctx) => { await sleep(30); return { run: ++state.runs, body: await ctx.jsonBody() }; });
app.post('/once/d1', (ctx, next) => idempotency({ store: toIdempotencyStore(d1(ctx.env)) })(ctx, next), async () => { await sleep(30); return { run: ++state.runs }; });

app.get('/cached', cache({ cacheControl: 'public, max-age=60', wait: true }), () => ({ n: ++state.cached }));

app.get('/workflow/:id', async (ctx) => {
  const wf = defineWorkflow('order', async (_in: any, step) => {
    const a = await step.run('a', () => ++state.runs);
    await step.sleep('nap', 10);
    return { a, b: await step.run('b', () => 'done') };
  }, { store: d1(ctx.env) });
  const first = await wf.start({}, { runId: ctx.params.id! });
  const again = await wf.start({}, { runId: ctx.params.id! });
  return { first: first.output, again: again.output, status: again.status };
});
// One workflow for all requests, with the same run at the same time
let sharedFlow: any;
app.get('/workflow-shared/:id', async (ctx) => {
  sharedFlow ??= defineWorkflow('shared', async (_in: any, step) => step.run('a', async () => { await sleep(20); return ++state.runs; }), { store: d1(ctx.env) });
  return { out: (await sharedFlow.start({}, { runId: ctx.params.id })).output };
});
app.get('/memory', async (ctx) => {
  const memory = createMemory({ driver: storeMemoryDriver(d1(ctx.env)) });
  const scope = { tenantId: 't', userId: 'u' };
  await memory.save(scope, { content: 'likes sticky rice' });
  return { found: JSON.stringify(await memory.search(scope, 'rice')).includes('sticky rice') };
});
app.get('/queue', async () => {
  const queue = createQueue({ retries: 1, backoffMs: 5 });
  const seen: any[] = [];
  queue.process('x', async (p: any) => { seen.push(p); if (seen.length === 1) throw new Error('again'); });
  await queue.enqueue('x', { n: 1 });
  await sleep(100);
  return seen;
});
app.get('/jsx', async () => ({ out: await renderToString(jsx('p', { children: '<b>' }) as any) }));
app.get('/jsx-stream', () => streamResponse(jsx(Suspense as any, {
  fallback: 'wait', children: (async () => { await sleep(10); return jsx('i', { children: 'late' }); })()
}) as any));

app.post('/hook', verifyWebhook({ secret }), (ctx) => ({ got: ctx.get('rawBody') }));
app.get('/hook/sign', async (ctx) => signWebhookPayload(String(ctx.query.body), secret));
app.get('/hook/send', async (ctx) => {
  const blocked = await sendWebhook('http://127.0.0.1/x', {}, { secret, retries: 0 }).then(() => false, () => true);
  const sent = await sendWebhook(`${ctx.env.UPSTREAM}/hook`, { a: 1 }, { secret, retries: 0, allowPrivateIps: true });
  return { blocked, sent };
});

const socket = () => {
  const [client, server] = Object.values(new (globalThis as any).WebSocketPair()) as any[];
  server.accept();
  server.addEventListener('message', (e: any) => server.send(`echo ${e.data}`));
  return new Response(null, { status: 101, webSocket: client } as any);
};
app.get('/ws', socket);
app.get('/ws/headers', securityHeaders(), (ctx) => { ctx.setCookie('seen', '1'); return socket(); });
// The headers of a reply of fetch() cannot be changed, so it is copied
app.get('/ws/proxy', tracing(), cors({ origin: '*' }), (ctx) => {
  ctx.setCookie('seen', '1');
  return fetch(`${ctx.env.UPSTREAM}/ws`, { headers: { upgrade: 'websocket' } });
});
app.get('/ws/traced', tracing(), (ctx) => fetch(`${ctx.env.UPSTREAM}/ws`, { headers: { upgrade: 'websocket' } }));

const sub = new BareEdge<any>();
sub.use(async (ctx, next) => { ctx.setHeader('x-sub', '1'); return next(); });
sub.get('/a', () => 'sub');
app.route('/sub', sub);

const pages = handle(app as any);

export default {
  fetch(req: Request, env: any, ctx: any) {
    // The same app behind the Pages adapter
    if (req.headers.get('x-pages')) return pages({ request: req, env, params: {}, data: {}, waitUntil: ctx.waitUntil.bind(ctx), next: async () => new Response() });
    return app.fetch(req, env, ctx);
  }
};
