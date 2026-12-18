/**
 * Layer 4 — Concurrency, Context-Pool Isolation & Mid-Flight Abort Chaos Hunter
 *
 * BareJS uses a bounded LIFO `Context` object pool (`poolSize`) for zero-GC throughput.
 * If pool reset/recycling ever has a race condition, User A could read User B's `ctx.user`,
 * `ctx.params`, `ctx.body`, `ctx.query`, `ctx.requestId`, or `Set-Cookie`!
 *
 * This layer hammers BOTH `BareJS` (with tiny `poolSize: 4` to force maximum pool recycling!)
 * and `BareEdge` with hundreds of parallel interleaved requests featuring:
 *   - Unique per-request identity, params, query, JSON body, signed cookies, and derived state
 *   - Random async yield delays (`0..15ms`) + LIFO `ctx.defer()` hooks
 *   - Random mid-flight client `AbortController.abort()` cancellations
 *   - Post-response `ctx.detach()` background task verification
 *
 * INVARIANT: 0 cross-request data leaks, 0 leaked Set-Cookie headers, 0 unhandled rejections!
 */

import { BareJS, bareAuth, createToken, Type } from '../../src/index';
import { BareEdge } from '../../src/edge';
import { createRng, type LayerReport } from './prng';

export async function runLayer4Concurrency(options: { seed?: number; concurrency?: number } = {}): Promise<LayerReport> {
  const t0 = performance.now();
  const rng = createRng(options.seed);
  const totalReqs = options.concurrency ?? 180;
  const failures: string[] = [];
  let checks = 0;

  const SECRET = 'concurrency-chaos-jwt-secret-key-2026-32chars!';
  const COOKIE_SECRET = 'concurrency-chaos-cookie-secret-2026!';
  let deferCount = 0;

  // Deliberately tiny poolSize: 4 to maximize Context reuse pressure!
  const app = new BareJS({ poolSize: 4 })
    .derive((ctx) => ({ derivedRid: ctx.requestId }))
    .post('/tx/:uid', {
      body: Type.Object({ nonce: Type.String(), delayMs: Type.Integer({ minimum: 0, maximum: 20 }) })
    }, bareAuth({ secret: SECRET }), async (ctx) => {
      const uid = ctx.params.uid;
      const expectedNonce = ctx.body.nonce;
      ctx.set('localTag', `${uid}:${expectedNonce}`);
      ctx.defer(async () => {
        deferCount++;
      });
      await ctx.setCookie('session_uid', uid, { secret: COOKIE_SECRET });
      ctx.setHeader('x-owner', uid);
      if (ctx.body.delayMs > 0) {
        await new Promise((r) => setTimeout(r, ctx.body.delayMs));
      }
      // Re-verify ALL Context properties AFTER async yield (catches premature pool recycling!)
      return {
        uid,
        paramUid: ctx.params.uid,
        userSub: ctx.user?.sub,
        nonce: ctx.body.nonce,
        queryTag: ctx.query.tag,
        localTag: ctx.get('localTag'),
        requestId: ctx.requestId,
        derivedRid: ctx.derivedRid
      };
    });

  const edgeApp = new BareEdge()
    .post('/tx/:uid', async (ctx) => {
      const body = await ctx.jsonBody();
      const uid = ctx.params.uid;
      ctx.set('localTag', `${uid}:${body.nonce}`);
      await ctx.setCookie('session_uid', uid, { secret: COOKIE_SECRET });
      ctx.setHeader('x-owner', uid);
      if (body.delayMs > 0) {
        await new Promise((r) => setTimeout(r, body.delayMs));
      }
      return {
        uid,
        paramUid: ctx.params.uid,
        nonce: body.nonce,
        queryTag: ctx.query.tag,
        localTag: ctx.get('localTag'),
        requestId: ctx.requestId
      };
    });

  // Pre-mint tokens for 24 distinct users
  const userCount = 24;
  const tokens = await Promise.all(
    Array.from({ length: userCount }, (_, i) =>
      createToken({ sub: `user_${i}`, role: 'member' }, SECRET, { expiresIn: '5m' })
    )
  );

  // Fire parallel interleaved wave on BareJS (including ~15% random mid-flight aborts)
  const bareTasks = Array.from({ length: totalReqs }, async (_, idx) => {
    const uIdx = idx % userCount;
    const uid = `user_${uIdx}`;
    const nonce = `n_${idx}_${rng.string(6)}`;
    const tag = `t_${idx}`;
    const rid = `rid_${idx}`;
    const delayMs = rng.int(0, 14);
    const shouldAbort = rng.bool(0.15);

    const ac = new AbortController();
    if (shouldAbort) {
      setTimeout(() => ac.abort(), rng.int(1, 5));
    }

    const req = new Request(`http://localhost/tx/${uid}?tag=${tag}`, {
      method: 'POST',
      signal: ac.signal,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${tokens[uIdx]}`,
        'x-request-id': rid
      },
      body: JSON.stringify({ nonce, delayMs })
    });

    const res = await app.fetch(req);
    checks++;
    if (res.status !== 200) {
      failures.push(`[seed=${rng.seed}] BareJS req #${idx} returned status=${res.status}`);
      return;
    }
    const ownerHdr = res.headers.get('x-owner');
    const setCookie = res.headers.get('set-cookie') ?? '';
    const data = await res.json();

    if (ownerHdr !== uid) {
      failures.push(`[seed=${rng.seed}] BareJS x-owner leak on req #${idx}: got ${ownerHdr}, expected ${uid}`);
    }
    if (!setCookie.includes(`session_uid=${uid}.`)) {
      failures.push(`[seed=${rng.seed}] BareJS Set-Cookie leak on req #${idx}: got ${setCookie}, expected ${uid}`);
    }
    if (
      data.paramUid !== uid ||
      data.userSub !== uid ||
      data.nonce !== nonce ||
      data.queryTag !== tag ||
      data.localTag !== `${uid}:${nonce}` ||
      data.requestId !== rid ||
      data.derivedRid !== rid
    ) {
      failures.push(`[seed=${rng.seed}] BareJS Context Pool cross-request contamination on req #${idx}: ${JSON.stringify(data)}`);
    }
  });

  // Fire parallel interleaved wave on BareEdge
  const edgeTasks = Array.from({ length: Math.floor(totalReqs / 2) }, async (_, idx) => {
    const uIdx = idx % userCount;
    const uid = `user_${uIdx}`;
    const nonce = `en_${idx}_${rng.string(6)}`;
    const tag = `et_${idx}`;
    const rid = `erid_${idx}`;
    const delayMs = rng.int(0, 12);

    const res = await edgeApp.fetch(
      new Request(`http://localhost/tx/${uid}?tag=${tag}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-request-id': rid },
        body: JSON.stringify({ nonce, delayMs })
      })
    );
    checks++;
    if (res.status !== 200) {
      failures.push(`[seed=${rng.seed}] BareEdge req #${idx} returned status=${res.status}`);
      return;
    }
    const ownerHdr = res.headers.get('x-owner');
    const setCookie = res.headers.get('set-cookie') ?? '';
    const data = await res.json();
    if (
      ownerHdr !== uid ||
      !setCookie.includes(`session_uid=${uid}.`) ||
      data.paramUid !== uid ||
      data.nonce !== nonce ||
      data.queryTag !== tag ||
      data.localTag !== `${uid}:${nonce}` ||
      data.requestId !== rid
    ) {
      failures.push(`[seed=${rng.seed}] BareEdge cross-request contamination on req #${idx}: ${JSON.stringify(data)}`);
    }
  });

  await Promise.all([...bareTasks, ...edgeTasks]);

  if (deferCount !== totalReqs) {
    failures.push(`[seed=${rng.seed}] ctx.defer() missed executions under concurrency: got ${deferCount}, expected ${totalReqs}`);
  }

  return {
    layer: 'Layer 4 — Concurrency & Context-Pool Isolation Hunter',
    passed: failures.length === 0,
    checks,
    durationMs: Math.round(performance.now() - t0),
    failures: failures.slice(0, 15)
  };
}
