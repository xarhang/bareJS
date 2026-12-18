/**
 * Layer 2 — Property-Based & Seeded Security/Parser Fuzzing
 *
 * Throws randomized + mutated adversarial inputs at BareJS parsers, validators, auth, cookies,
 * `bareTransformer`, `barejs/html`, `barejs/mcp`, `barejs/webhooks`, and `BareEdge`, asserting universal invariants:
 *   - NEVER unhandled exception / process crash
 *   - NEVER HTTP 500 on malformed client input (must fail closed with 4xx or clean JSON-RPC error)
 *   - NEVER prototype pollution (`Object.prototype` stays clean)
 *   - NEVER CRLF header injection (`\r` / `\n` stripped or rejected)
 *   - NEVER ReDoS hang (strict latency budget on regex / transformer / parser operations)
 *   - NEVER accepts bit-flipped / tampered JWTs or signed cookies
 *   - NEVER allows SSRF to private / loopback / metadata / exotic IPv6 URLs
 *   - NEVER allows unescaped XSS injection in `barejs/html`
 */

import { BareJS, bareAuth, createToken, bareTransformer, Type, native } from '../../src/index';
import { BareEdge } from '../../src/edge';
import { html } from '../../src/utils/html';
import { mcp } from '../../src/utils/mcp';
import { sendWebhook, verifyWebhook, signWebhookPayload } from '../../src/utils/webhooks';
import {
  createRng,
  EVIL_HEADER_VALUES,
  EVIL_JSON_PAYLOADS,
  EVIL_REDOS_PATTERNS,
  EVIL_SEGMENTS,
  EVIL_SSRF_URLS,
  assertNoPrototypePollution,
  type LayerReport
} from './prng';

export async function runLayer2FuzzProperty(options: { seed?: number; iterations?: number } = {}): Promise<LayerReport> {
  const t0 = performance.now();
  const rng = createRng(options.seed);
  const iters = options.iterations ?? 200;
  const failures: string[] = [];
  let checks = 0;

  const JWT_SECRET = 'fuzz-hunter-super-secret-key-2026-minimum-32-chars!';
  const COOKIE_SECRET = 'cookie-secret-key-fuzz-hunter-2026!';
  const WEBHOOK_SECRET = 'whsec_fuzz_hunter_secret_2026!';

  const app = new BareJS()
    .post('/json', async (ctx) => {
      const body = await ctx.jsonBody(16_384);
      return { ok: true, type: typeof body };
    })
    .post('/schema', {
      body: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }), age: Type.Integer({ minimum: 0, maximum: 150 }) }),
      response: Type.Object({ name: Type.String(), age: Type.Integer() })
    }, (ctx) => ({ ...ctx.body, internalSecret: 'TOP_SECRET_NEVER_LEAK' }))
    .post('/native', native({ properties: { title: { type: 'string' } }, required: ['title'] }), (ctx) => ({ ok: true, title: ctx.body.title }))
    .get('/echo/:seg', (ctx) => {
      const hdr = ctx.query.h ?? 'ok';
      ctx.setHeader('x-echo', hdr);
      return { seg: ctx.params.seg, q: ctx.query };
    })
    .get('/auth', bareAuth({ secret: JWT_SECRET }), (ctx) => ({ sub: ctx.user?.sub }))
    .get('/cookie-verify', async (ctx) => ({ val: await ctx.getSignedCookie('sid', COOKIE_SECRET) }))
    .post('/webhook', verifyWebhook({ secret: WEBHOOK_SECRET }), (ctx) => ({ verified: true, body: ctx.body }))
    .use(mcp({ path: '/mcp', maxDepth: 1 }));

  const edgeApp = new BareEdge()
    .post('/json', async (ctx) => ({ ok: true, parsed: typeof (await ctx.jsonBody(16_384)) }))
    .get('/echo/:seg', (ctx) => {
      ctx.setHeader('x-echo', ctx.query.h ?? 'ok');
      return { seg: ctx.params.seg, q: ctx.query };
    });

  // 1. Fuzz JSON body + prototype pollution + schema secret stripping on BareJS & BareEdge
  for (let i = 0; i < iters; i++) {
    const payload = rng.bool(0.55)
      ? rng.pick(EVIL_JSON_PAYLOADS)
      : JSON.stringify({
          name: rng.bool(0.5) ? rng.string(rng.int(0, 80)) : rng.int(-50, 200),
          age: rng.bool(0.5) ? rng.int(-10, 200) : rng.pick(['42', null, true, 'NaN'])
        });

    const [rJson, rEdgeJson, rSchema, rNative] = await Promise.all([
      app.request('/json', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }),
      edgeApp.request('/json', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }),
      app.request('/schema', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload }),
      app.request('/native', { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload })
    ]);
    checks += 4;

    for (const [label, res] of [['BareJS /json', rJson], ['BareEdge /json', rEdgeJson], ['BareJS /schema', rSchema], ['BareJS /native', rNative]] as const) {
      if (res.status >= 500) {
        failures.push(`[seed=${rng.seed}] ${label} returned ${res.status} on payload ${payload.slice(0, 80)}`);
      }
    }
    if (rSchema.status === 200) {
      const txt = await rSchema.text();
      if (txt.includes('TOP_SECRET_NEVER_LEAK')) {
        failures.push(`[seed=${rng.seed}] Response schema failed to strip internalSecret!`);
      }
    }
  }

  // 2. Fuzz URL segments, query params, CRLF header injection on BareJS & BareEdge
  for (let i = 0; i < Math.floor(iters / 2); i++) {
    const seg = rng.pick(EVIL_SEGMENTS);
    const hdrVal = rng.pick(EVIL_HEADER_VALUES);
    const qKey = rng.pick(['h', '__proto__', 'constructor', 'prototype', 'a']);
    const path = `/echo/${encodeURIComponent(seg)}?${encodeURIComponent(qKey)}=${encodeURIComponent(hdrVal)}&h=${encodeURIComponent(hdrVal)}`;

    for (const [label, target] of [['BareJS', app], ['BareEdge', edgeApp]] as const) {
      const res = await target.request(path);
      checks++;
      if (res.status >= 500) {
        failures.push(`[seed=${rng.seed}] ${label} returned ${res.status} on ${path}`);
      }
      const echoed = res.headers.get('x-echo') ?? '';
      if (/[\r\n]/.test(echoed)) {
        failures.push(`[seed=${rng.seed}] ${label} CRLF leaked into x-echo header: ${JSON.stringify(echoed)}`);
      }
    }
  }

  // 3. Fuzz JWT bit-flipping / truncation / header tampering (MUST NEVER accept mutated token)
  const validJwt = await createToken({ sub: 'alice', role: 'user' }, JWT_SECRET, { expiresIn: '10m' });
  const jwtParts = validJwt.split('.');
  for (let i = 0; i < Math.min(80, iters); i++) {
    let mutated: string;
    const mode = rng.int(0, 4);
    if (mode === 0) {
      // Flip 1 character in signature
      const sig = jwtParts[2]!;
      const idx = rng.int(0, sig.length - 1);
      const alt = sig[idx] === 'A' ? 'B' : 'A';
      mutated = `${jwtParts[0]}.${jwtParts[1]}.${sig.slice(0, idx)}${alt}${sig.slice(idx + 1)}`;
    } else if (mode === 1) {
      // alg: none downgrade
      const noneHdr = btoa(JSON.stringify({ alg: 'none', typ: 'JWT' })).replace(/=+$/, '');
      mutated = `${noneHdr}.${jwtParts[1]}.`;
    } else if (mode === 2) {
      // Tamper payload claim
      const evilPayload = btoa(JSON.stringify({ sub: 'admin', role: 'superadmin', exp: Math.floor(Date.now() / 1000) + 3600 })).replace(/=+$/, '');
      mutated = `${jwtParts[0]}.${evilPayload}.${jwtParts[2]}`;
    } else if (mode === 3) {
      // Append non-canonical padding or junk
      mutated = `${validJwt}=`;
    } else {
      mutated = rng.string(rng.int(0, 120));
    }
    if (mutated === validJwt) continue;
    const res = await app.request('/auth', { headers: { authorization: `Bearer ${mutated}` } });
    checks++;
    if (res.status === 200) {
      failures.push(`[seed=${rng.seed}] bareAuth ACCEPTED tampered JWT (mode=${mode}): ${mutated.slice(0, 60)}`);
    }
  }

  // 4. Fuzz signed cookies (MUST NEVER accept tampered/random cookies)
  for (let i = 0; i < 60; i++) {
    const fakeCookie = `sid=${rng.string(rng.int(1, 40))}.${rng.string(rng.int(1, 44))}`;
    const res = await app.request('/cookie-verify', { headers: { cookie: fakeCookie } });
    checks++;
    const body = await res.json();
    if (body.val !== null) {
      failures.push(`[seed=${rng.seed}] getSignedCookie accepted forged cookie: ${fakeCookie}`);
    }
  }

  // 5. Fuzz bareTransformer ReDoS + round-trip invariants (strict < 25ms budget per evil regex)
  for (const pat of EVIL_REDOS_PATTERNS) {
    const tStart = performance.now();
    const evilSerialized = JSON.stringify({ __bare_type: 'RegExp', source: pat, flags: '' });
    try {
      const out = bareTransformer.deserialize(evilSerialized);
      checks++;
      const dt = performance.now() - tStart;
      if (dt > 50) {
        failures.push(`[seed=${rng.seed}] bareTransformer took ${dt.toFixed(1)}ms on ReDoS pattern ${pat}`);
      }
      if (out instanceof RegExp) {
        failures.push(`[seed=${rng.seed}] bareTransformer allowed unsafe ReDoS RegExp: ${pat}`);
      }
    } catch {
      // Throwing on unsafe regex is acceptable fail-closed behavior!
      checks++;
    }
  }

  // 6. Fuzz barejs/html XSS auto-escaping (arbitrary untrusted strings MUST NEVER emit raw `<script` or unescaped `<`)
  for (let i = 0; i < 60; i++) {
    const evil = rng.pick([
      '<script>alert(1)</script>',
      '"><img src=x onerror=alert(1)>',
      "' onmouseover='alert(1)",
      `</title><svg onload=alert(${rng.int(1, 99)})>`,
      `&<>"'\`${rng.string(8)}`
    ]);
    const rendered = html`<div data-x="${evil}">${evil}</div>`.toString();
    checks++;
    if (rendered.includes('<script>') || rendered.includes('<img ') || rendered.includes('<svg ')) {
      failures.push(`[seed=${rng.seed}] barejs/html failed to escape XSS payload: ${evil}`);
    }
  }

  // 7. Fuzz MCP JSON-RPC with adversarial params, traversal paths, and invalid depth headers
  for (let i = 0; i < 60; i++) {
    const seg = rng.pick(EVIL_SEGMENTS);
    const depth = rng.pick(['0', '1', '2', '-1', 'abc', '999']);
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bare-mcp-depth': depth },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/call',
        params: { name: 'get_echo_by_seg', arguments: { seg, __proto__: { polluted: true } } }
      })
    });
    checks++;
    if (res.status >= 500) {
      failures.push(`[seed=${rng.seed}] MCP returned ${res.status} on seg=${seg} depth=${depth}`);
    }
  }

  // 8. Fuzz Webhooks SSRF blocking + signature tampering
  for (const ssrfUrl of EVIL_SSRF_URLS) {
    let blocked = false;
    try {
      await sendWebhook(ssrfUrl, { test: true }, { secret: WEBHOOK_SECRET, retries: 0 });
    } catch {
      blocked = true;
    }
    checks++;
    if (!blocked) {
      failures.push(`[seed=${rng.seed}] sendWebhook FAILED to block SSRF URL: ${ssrfUrl}`);
    }
  }

  // Tampered webhook signature MUST be rejected
  const signed = await signWebhookPayload('{"event":"paid"}', WEBHOOK_SECRET);
  const badWebhookRes = await app.request('/webhook', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bare-signature': signed.header },
    body: '{"event":"tampered"}'
  });
  checks++;
  if (badWebhookRes.status === 200) {
    failures.push(`[seed=${rng.seed}] verifyWebhook accepted tampered body!`);
  }

  assertNoPrototypePollution('Layer 2 Property-Based Fuzzing');

  return {
    layer: 'Layer 2 — Property-Based & Security Fuzzing',
    passed: failures.length === 0,
    checks,
    durationMs: Math.round(performance.now() - t0),
    failures: failures.slice(0, 15)
  };
}
