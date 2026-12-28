import { afterEach, describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { BareJS, Context, rateLimit } from '../src/index';
import { BODY_BYTES, TRUSTED_FRAMING } from '../src/core/context';
import { isJsonType } from '../src/core/json-type';
import { setMainLink } from '../src/core/cluster-link';
import { trimSpace } from '../src/core/cookie-text';
import { RateTable } from '../src/security/rate-table';

const CLUSTER_KEY = Symbol.for('barejs.cluster');
const origClusterLink = (globalThis as any)[CLUSTER_KEY]?.link;
const origDateNow = Date.now;

afterEach(() => {
  Date.now = origDateNow;
  setMainLink(origClusterLink);
});

const makeCtx = (url: string, init: RequestInit = {}, trustProxy: boolean | string[] = false, params: Record<string, string> = {}): Context => {
  const ctx = new Context(trustProxy, params);
  ctx.req = new Request(url, init);
  return ctx;
};

describe('Mutation coverage: cookie-text.ts', () => {
  it('trims only ASCII spaces (32) and tabs (9), preserving no-break spaces and returning unchanged reference', () => {
    expect(trimSpace('')).toBe('');
    expect(trimSpace('   \t\t  ')).toBe('');
    expect(trimSpace(' \tabc\t ')).toBe('abc');
    expect(trimSpace('abc')).toBe('abc');
    expect(trimSpace('  abc')).toBe('abc');
    expect(trimSpace('abc  ')).toBe('abc');
    expect(trimSpace('\tabc')).toBe('abc');
    expect(trimSpace('abc\t')).toBe('abc');
    expect(trimSpace('\u00a0__Host-sid\u00a0')).toBe('\u00a0__Host-sid\u00a0');
    expect(trimSpace(' \u00a0x\t')).toBe('\u00a0x');
    expect(trimSpace('a b')).toBe('a b');
    expect(trimSpace('a')).toBe('a');
  });
});

describe('Mutation coverage: rateLimit.ts', () => {
  it('enforces store-backed rate limiting and exact count > max boundary', async () => {
    const fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;
    let count = 0;
    const mw = rateLimit({
      windowMs: 10_000,
      max: 2,
      store: {
        increment: async () => ({ count: ++count, resetAt: fakeNow + 5000 })
      }
    });
    const next = () => new Response('ok', { status: 200 });
    const r1 = await mw(makeCtx('http://x/a'), next);
    expect(r1.status).toBe(200);
    const r2 = await mw(makeCtx('http://x/a'), next);
    expect(r2.status).toBe(200);
    const r3 = await mw(makeCtx('http://x/a'), next);
    expect(r3.status).toBe(429);
    expect(r3.headers.get('Retry-After')).toBe('5');
  });

  it('uses clusterLink when shared, caches own refusals with exact boundary, and evicts at MAX_REFUSED (10_000)', async () => {
    let fakeNow = 2_000_000;
    Date.now = () => fakeNow;

    const calls: string[] = [];
    let reply: [number, number, boolean] = [1, fakeNow + 5000, true];
    setMainLink({
      main: false,
      slot: 0,
      on() {},
      cast() {},
      call: async (_op: string, args: any[]) => {
        calls.push(String(args[1]));
        return reply;
      }
    });

    // perWorker: true must NOT call clusterLink
    const perWorkerMw = rateLimit({ windowMs: 5000, max: 1, perWorker: true, keyGenerator: () => 'pw' });
    expect((await perWorkerMw(makeCtx('http://x/'), () => new Response('ok'))).status).toBe(200);
    expect(calls.length).toBe(0);

    // Shared cluster rate limit
    const mw = rateLimit({
      windowMs: 5000,
      max: 2,
      name: 'mut-cluster',
      keyGenerator: (ctx) => ctx.query.k ?? 'k0'
    });
    const next = () => new Response('ok', { status: 200 });

    // count === max (2) must pass AND must NOT cache refusal
    reply = [2, fakeNow + 5000, true];
    expect((await mw(makeCtx('http://x/?k=exact'), next)).status).toBe(200);
    expect(calls.length).toBe(1);
    expect((await mw(makeCtx('http://x/?k=exact'), next)).status).toBe(200);
    expect(calls.length).toBe(2);

    // count > max with isOwn === false must return 429 but NOT cache refusal
    reply = [3, fakeNow + 5000, false];
    expect((await mw(makeCtx('http://x/?k=other'), next)).status).toBe(429);
    expect(calls.length).toBe(3);
    reply = [1, fakeNow + 5000, false];
    expect((await mw(makeCtx('http://x/?k=other'), next)).status).toBe(200);
    expect(calls.length).toBe(4);

    // count > max with isOwn === true caches refusal until exact resetAt boundary
    reply = [3, fakeNow + 5000, true];
    expect((await mw(makeCtx('http://x/?k=mine'), next)).status).toBe(429);
    expect(calls.length).toBe(5);
    // Still cached at fakeNow + 4999
    fakeNow += 4999;
    expect((await mw(makeCtx('http://x/?k=mine'), next)).status).toBe(429);
    expect(calls.length).toBe(5);
    // Exact boundary fakeNow === until: must evict cache and call link again
    fakeNow += 1;
    reply = [1, fakeNow + 5000, true];
    expect((await mw(makeCtx('http://x/?k=mine'), next)).status).toBe(200);
    expect(calls.length).toBe(6);

    // Eviction boundary at MAX_REFUSED = 10_000 (not 10_001)
    const evMw = rateLimit({
      windowMs: 100_000,
      max: 1,
      name: 'mut-refused-evict',
      keyGenerator: (ctx) => ctx.query.k ?? '0'
    });
    const prevCalls = calls.length;
    reply = [2, fakeNow + 100_000, true];
    // Insert keys 0..9999 (10,000 refused entries)
    for (let i = 0; i < 10_000; i++) {
      await evMw(makeCtx(`http://x/?k=r${i}`), next);
    }
    // 10,001st entry must evict r0
    await evMw(makeCtx('http://x/?k=r10000'), next);
    const beforeCheck = calls.length;
    // Checking r0 must hit clusterLink again because it was evicted
    reply = [1, fakeNow + 100_000, true];
    expect((await evMw(makeCtx('http://x/?k=r0'), next)).status).toBe(200);
    expect(calls.length).toBe(beforeCheck + 1);
    expect(beforeCheck - prevCalls).toBe(10_001);
  });
});

describe('Mutation coverage: rate-table.ts', () => {
  it('enforces exact resetAt boundaries on hit(), findDroppable(), overflow, and prune()', () => {
    const t = new RateTable(1000, 3, 2);

    // Exact hit() boundary: now === resetAt resets count to 1
    expect(t.hit('a', 100)).toEqual({ count: 1, resetAt: 1100, key: 'a' });
    expect(t.hit('a', 1099)).toEqual({ count: 2, resetAt: 1100, key: 'a' });
    expect(t.hit('a', 1100)).toEqual({ count: 1, resetAt: 2100, key: 'a' });

    // Fill slot 1 with b (exp = 2200)
    expect(t.hit('b', 1200)).toEqual({ count: 1, resetAt: 2200, key: 'b' });
    // Now full; at now === 2100 (exact >= resetAt of slot 0 'a'), 'c' reuses slot 0
    expect(t.hit('c', 2100)).toEqual({ count: 1, resetAt: 3100, key: 'c' });

    // prune(now) exact >= boundary: at 2200, 'b' (resetAt 2200) is dropped, 'c' (3100) stays
    expect(t.prune(2200)).toBe(1);
    expect(t.prune(3099)).toBe(1);
    expect(t.prune(3100)).toBe(0);

    // findDroppable() exact now === resetAt boundary:
    // Slot 0 ('high') has count 5 and resetAt 1100; slot 1 ('low') has count 1 and resetAt 1200.
    // At exact now === 1100, slot 0 is expired (now >= resetAt) so it MUST be evicted, keeping 'low' (count becomes 2 at 1150).
    const tf = new RateTable(1000, 10, 2);
    for (let i = 0; i < 5; i++) tf.hit('high', 100);
    tf.hit('low', 200);
    tf.hit('newcomer', 1100);
    expect(tf.hit('low', 1150).count).toBe(2);
  });

  it('handles overflow exact resetAt boundary and findDroppable early-break rules', () => {
    // 1. All buckets limited (max = 2, maxEntries = 2) -> overflow
    const ov = new RateTable(1000, 2, 2);
    ov.hit('a', 100); ov.hit('a', 100);
    ov.hit('b', 100); ov.hit('b', 100);
    const o1 = ov.hit('c', 200);
    // Limit to count > max (2) so findDroppable returns -1
    const ov2 = new RateTable(1000, 1, 2);
    ov2.hit('a', 100); ov2.hit('a', 100);
    ov2.hit('b', 100); ov2.hit('b', 100);
    const f1 = ov2.hit('x', 200);
    expect(f1.count).toBe(1);
    expect(f1.resetAt).toBe(1200);
    const f2 = ov2.hit('y', 1099);
    expect(f2.count).toBe(2);
    expect(f2.resetAt).toBe(1200);
    // At exact now === 1200 (now >= overflow.resetAt), overflow resets to 1
    // First keep a and b still active & limited by hitting at 1000? Reset with fresh table:
    const ov3 = new RateTable(1000, 1, 2);
    ov3.hit('a', 500); ov3.hit('a', 500);
    ov3.hit('b', 500); ov3.hit('b', 500);
    expect(ov3.hit('x', 500).resetAt).toBe(1500);
    // Wait: bump a/b reset is impossible without expiring, so test exact overflow reset with windowMs=1000 and hit at 500->1500:
    // Use another table where a/b expire AFTER overflow? Overflow resetAt is always first_overflow_now + windowMs >= a.resetAt.
    // Still verify when overflow.resetAt is reached on the table directly (using public property `overflow`):
    ov3.overflow = { count: 9, resetAt: 1000 };
    const rReset = ov3.hit('z', 1000);
    expect(rReset.count).toBe(1);
    expect(rReset.resetAt).toBe(2000);
    // Also verify non-reset when now === overflow.resetAt - 1
    ov3.overflow = { count: 9, resetAt: 1000 };
    const rKeep = ov3.hit('z', 999);
    expect(rKeep.count).toBe(10);
    expect(rKeep.resetAt).toBe(1000);
    void o1;

    // 2. findDroppable lowest === 1 early break AND EVICTION_CHOICES === 8 boundary
    const t8 = new RateTable(10_000, 10, 12);
    // Insert 12 clients: slot 0 has count 5, slot 1..7 have count 5, slot 8 has count 2, slot 9..11 have count 5
    for (let i = 0; i < 12; i++) {
      const hits = i === 8 ? 2 : 5;
      for (let h = 0; h < hits; h++) t8.hit(`k${i}`, 100);
    }
    // hand starts at 0; looking at exactly 8 slots (k0..k7) must stop before k8 and evict k0 (count 5), NOT k8 (count 2)
    t8.hit('new1', 200);
    // k8 must still have count 2 (if incremented -> 3), whereas k0 was evicted (if hit -> 1)
    expect(t8.hit('k8', 200).count).toBe(3);
    expect(t8.hit('k0', 200).count).toBe(1);

    // lowest === 1 early break: slot 0 has count 1, slot 1 has count 5 -> slot 0 evicted immediately
    const t1 = new RateTable(10_000, 10, 4);
    t1.hit('one', 100);
    for (let i = 0; i < 3; i++) { t1.hit(`f${i}`, 100); t1.hit(`f${i}`, 100); }
    t1.hit('evictor', 200);
    // 'one' was dropped (count resets to 1), 'f0' kept (count becomes 3)
    expect(t1.hit('f0', 200).count).toBe(3);
    expect(t1.hit('one', 200).count).toBe(1);

    // Also test case where first 8 slots are all limited (found === -1 at looked === 8) so it MUST keep scanning to slot 9 (found !== -1 check)
    const tScan = new RateTable(10_000, 2, 12);
    for (let i = 0; i < 12; i++) {
      const hits = i === 9 ? 2 : 3; // slots 0..8 limited (count 3 > max 2), slot 9 droppable (count 2)
      for (let h = 0; h < hits; h++) tScan.hit(`s${i}`, 100);
    }
    tScan.hit('incoming', 200);
    // Slot 9 ('s9') must have been found and evicted!
    expect(tScan.hit('s9', 200).count).toBe(1);
    expect(tScan.hit('s0', 200).count).toBe(4);
  });
});

describe('Mutation coverage: context.ts', () => {
  it('checks isJsonType boundaries', () => {
    expect(isJsonType(null)).toBe(false);
    expect(isJsonType(undefined)).toBe(false);
    expect(isJsonType('')).toBe(false);
    expect(isJsonType('application/json')).toBe(true);
    expect(isJsonType('APPLICATION/JSON; charset=utf-8')).toBe(true);
    expect(isJsonType('application/problem+json')).toBe(true);
    expect(isJsonType('/a+json')).toBe(false); // slash === 0
    expect(isJsonType('a/+json')).toBe(false); // slash === mime.length - 6
    expect(isJsonType('a/b+json')).toBe(true); // slash === 1 < 8 - 6 = 2
    expect(isJsonType('text/plain')).toBe(false);
  });

  it('exercises _peerIp, detach, signal/onAbort, and requestId caching & boundaries', () => {
    // _peerIp string & empty string & memoization
    const c1 = makeCtx('http://x/a');
    c1._peerSource = '10.0.0.1';
    expect(c1.ip).toBe('10.0.0.1');
    expect(c1._peerIp).toBe('10.0.0.1');
    c1._peerSource = '';
    c1._peerIpVal = undefined;
    expect(c1._peerIp).toBeUndefined();
    expect(c1.ip).toBe('0.0.0.0');

    // detach clones params when non-empty, leaves EMPTY_PARAMS alone
    const cDet = makeCtx('http://x/a', {}, false, { id: '1' });
    const origParams = cDet.params;
    cDet.detach();
    expect(cDet.params).toEqual({ id: '1' });
    expect(cDet.params).not.toBe(origParams);

    const cEmpty = new Context(false);
    cEmpty.reset(new Request('http://x/a'));
    const emptyRef = cEmpty.params;
    cEmpty.detach();
    expect(cEmpty.params).toBe(emptyRef);

    // onAbort when already aborted via _triggerAbort (this._aborted === true while req.signal.aborted === false)
    const cAb = makeCtx('http://x/a');
    cAb._triggerAbort();
    let fired = false;
    const unsub = cAb.onAbort(() => { fired = true; });
    expect(fired).toBe(true);
    expect(cAb.signal.aborted).toBe(true);
    unsub();

    // onAbort forwarding from req.signal
    const ac = new AbortController();
    const cFwd = makeCtx('http://x/a', { signal: ac.signal });
    let fwdFired = false;
    cFwd.onAbort(() => { fwdFired = true; });
    ac.abort();
    expect(fwdFired).toBe(true);
    expect(cFwd._aborted).toBe(true);

    // requestId caching and exact length boundaries (0, 1, 128, 129)
    const cId128 = makeCtx('http://x/a', { headers: { 'x-request-id': 'r'.repeat(128) } });
    expect(cId128.requestId).toBe('r'.repeat(128));
    expect(cId128.requestId).toBe('r'.repeat(128));
    const cId129 = makeCtx('http://x/a', { headers: { 'x-request-id': 'r'.repeat(129) } });
    expect(cId129.requestId).not.toBe('r'.repeat(129));
    expect(cId129.requestId.length).toBeGreaterThan(0);
    const cIdEmpty = makeCtx('http://x/a', { headers: { 'x-request-id': '\x01\x02' } });
    expect(cIdEmpty.requestId).not.toBe('');
  });

  it('exercises query, queryAll, getQuery, and cookies parsing edge cases', () => {
    const c = makeCtx('http://x/p?a+1=v%201&flag&empty=&k%41=val%ZZ&&a=2#frag');
    expect(c.query).toEqual({ 'a 1': 'v 1', flag: '', empty: '', kA: 'val%ZZ', a: '2' });
    // Cached hit
    expect(c.query).toBe(c.query);
    expect(c.getQuery('kA')).toBe('val%ZZ');
    expect(c.getQuery('toString')).toBeUndefined();

    // Exact trailing amp & hash boundary
    const cEdge = makeCtx('http://x/p?x=1&');
    expect(cEdge.query).toEqual({ x: '1' });
    const cHash = makeCtx('http://x/p?x=1#y=2');
    expect(cHash.query).toEqual({ x: '1' });
    const cEqAtEnd = makeCtx('http://x/p?x#y=2');
    expect(cEqAtEnd.query).toEqual({ x: '' });
    const cNoQ = makeCtx('http://x/p');
    expect(cNoQ.queryAll('a')).toEqual([]);

    // Cookies: empty header, valueless cookie, trailing semicolon, % decoding, bad %, __proto__/constructor/prototype
    const cNoCookie = makeCtx('http://x/p');
    expect(cNoCookie.cookies).toEqual({});
    expect(cNoCookie.cookies).toBe(cNoCookie.cookies);

    const cCook = makeCtx('http://x/p', {
      headers: {
        cookie: 'noval;  a = 1%202 ; bad=%ZZ; __proto__=p; constructor=c; prototype=pr; tail=ok;'
      }
    });
    expect(cCook.cookies).toEqual({ a: '1 2', bad: '%ZZ', tail: 'ok' });
    expect(Object.hasOwn(cCook.cookies, '__proto__')).toBe(false);
    expect(Object.hasOwn(cCook.cookies, 'constructor')).toBe(false);
    expect(Object.hasOwn(cCook.cookies, 'prototype')).toBe(false);
    // Trailing '=' edge
    const cCookEq = makeCtx('http://x/p', { headers: { cookie: 'a=1; noval2' } });
    expect(cCookEq.cookies).toEqual({ a: '1' });
    const cCookSemiEq = makeCtx('http://x/p', { headers: { cookie: 'k=v;=empty;x=y' } });
    expect(cCookSemiEq.cookies).toEqual({ k: 'v', x: 'y' });
  });

  it('exercises setCookie, getSignedCookie, deleteCookie validation and signing', () => {
    const c = makeCtx('http://x/p');
    expect(() => c.setCookie('a', '1', { domain: 'bad domain' })).toThrow('Invalid cookie domain');
    expect(() => c.setCookie('a', '1', { sameSite: 'Bogus' as any })).toThrow('Invalid cookie sameSite');
    expect(() => c.setCookie('a', '1', { sameSite: 'Strict' })).not.toThrow();
    expect(() => c.setCookie('a', '1', { sameSite: 'None' })).not.toThrow();
    expect(() => c.setCookie('a', '1', { secret: undefined })).toThrow();

    const cOpts = makeCtx('http://x/p');
    cOpts.setCookie('s', 'hello', {
      domain: 'example.com',
      maxAge: 60.9,
      expires: new Date(0),
      httpOnly: false,
      secure: true,
      sameSite: 'Strict',
      secret: 'cookie-secret-123'
    });
    cOpts.setCookie('noage', 'v', { maxAge: NaN, expires: new Date('invalid') });
    const res = cOpts.text('ok');
    const sc = res.headers.getSetCookie();
    expect(sc[0]).toContain('Domain=example.com');
    expect(sc[0]).toContain('Max-Age=60');
    expect(sc[0]).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(sc[0]).not.toContain('HttpOnly');
    expect(sc[0]).toContain('Secure');
    expect(sc[0]).toContain('SameSite=Strict');
    expect(sc[1]).not.toContain('Max-Age=');
    expect(sc[1]).not.toContain('Expires=');
    expect(sc[1]).toContain('HttpOnly');

    // getSignedCookie edge cases
    const sig = createHmac('sha256', 'sec').update('tok=val').digest('base64url');
    const cSigned = makeCtx('http://x/p', {
      headers: { cookie: `tok=val.${sig}; empty=; nodot=abc; badsig=val.short; wrong=${'val.' + 'A'.repeat(43)}; dot0=.${sig}` }
    });
    expect(cSigned.getSignedCookie('missing', 'sec')).toBeNull();
    expect(cSigned.getSignedCookie('empty', 'sec')).toBeNull();
    expect(cSigned.getSignedCookie('nodot', 'sec')).toBeNull();
    expect(cSigned.getSignedCookie('badsig', 'sec')).toBeNull();
    expect(cSigned.getSignedCookie('wrong', 'sec')).toBeNull();
    expect(cSigned.getSignedCookie('tok', 'sec')).toBe('val');
    expect(cSigned.getSignedCookie('dot0', 'sec')).toBeNull();
  });

  it('exercises jsonBodySyncOrAsync, parseStrictNonNegInt, rawBytes, rawText, and trusted framing boundaries', async () => {
    // 1. BODY_BYTES fast path & exact maxBytes boundary + 413 vs syntax error
    const cHeldOk = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}'
    });
    (cHeldOk.req as any)[BODY_BYTES] = Buffer.from('{"a":1}');
    expect(await cHeldOk.jsonBody(7)).toEqual({ a: 1 });
    // Cached body return
    expect(cHeldOk.jsonBodySyncOrAsync(7)).toEqual({ a: 1 });

    const cHeldOver = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":12}'
    });
    (cHeldOver.req as any)[BODY_BYTES] = Buffer.from('{"a":12}');
    await expect(cHeldOver.jsonBody(7)).rejects.toMatchObject({ status: 413 });

    const cHeldBad = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad'
    });
    (cHeldBad.req as any)[BODY_BYTES] = Buffer.from('{bad');
    expect(await cHeldBad.jsonBody(10, false)).toBeNull();

    const cHeldUtf8Over = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '"ລາວ"'
    });
    (cHeldUtf8Over.req as any)[BODY_BYTES] = Buffer.from('"ລາວ"');
    // UTF-8 byte length is 11, char length is 5 (5*3=15 > 6)
    await expect(cHeldUtf8Over.jsonBody(6)).rejects.toMatchObject({ status: 413 });

    // Content-length header exact boundary & parseStrictNonNegInt whitespace/tabs/digits/invalid
    const cClTab = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': ' \t7\t ' },
      body: '{"a":1}'
    });
    (cClTab.req as any)[TRUSTED_FRAMING] = true;
    expect(await cClTab.jsonBody(7)).toEqual({ a: 1 });

    const cClOver = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '8' },
      body: '{"a":12}'
    });
    (cClOver.req as any)[TRUSTED_FRAMING] = true;
    await expect(cClOver.jsonBody(7)).rejects.toMatchObject({ status: 413 });

    const cClZero = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '0' },
      body: ''
    });
    (cClZero.req as any)[TRUSTED_FRAMING] = true;
    expect(await cClZero.jsonBody(7)).toBeNull();

    const cClNonDigit = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': ' 7x ' },
      body: '{"a":1}'
    });
    (cClNonDigit.req as any)[TRUSTED_FRAMING] = true;
    expect(await cClNonDigit.jsonBody(7)).toEqual({ a: 1 });

    const cClSlash = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '   ' },
      body: '{"a":1}'
    });
    (cClSlash.req as any)[TRUSTED_FRAMING] = true;
    expect(await cClSlash.jsonBody(7)).toEqual({ a: 1 });

    const cClTe = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '7', 'transfer-encoding': 'chunked' },
      body: '{"a":1}'
    });
    (cClTe.req as any)[TRUSTED_FRAMING] = true;
    expect(await cClTe.jsonBody(7)).toEqual({ a: 1 });

    // Non-trusted framing with invalid JSON and throwOnSyntaxError=false vs true
    const cAsyncBad = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{bad'
    });
    expect(await cAsyncBad.jsonBody(100, false)).toBeNull();

    const cNoBody = makeCtx('http://x/j', {
      method: 'GET',
      headers: { 'content-type': 'application/json' }
    });
    expect(await cNoBody.jsonBody(100)).toBeNull();

    // Trusted framing with async text rejection / bad JSON
    const cTrustedBad = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '4' },
      body: '{bad'
    });
    (cTrustedBad.req as any)[TRUSTED_FRAMING] = true;
    expect(await cTrustedBad.jsonBody(10, false)).toBeNull();

    const cTrusted413 = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '5' },
      body: '"ລາ"' // 8 UTF-8 bytes
    });
    (cTrusted413.req as any)[TRUSTED_FRAMING] = true;
    await expect(cTrusted413.jsonBody(5)).rejects.toMatchObject({ status: 413 });

    // rawBytes & rawText exact boundaries and _rawBody caching
    const cRawExact = makeCtx('http://x/r', {
      method: 'POST',
      headers: { 'content-length': '5' },
      body: 'hello'
    });
    (cRawExact.req as any)[TRUSTED_FRAMING] = true;
    expect(await cRawExact.rawText(5)).toBe('hello');
    expect((await cRawExact.rawBytes(5)).byteLength).toBe(5);
    await expect(cRawExact.rawBytes(4)).rejects.toMatchObject({ status: 413 });

    const cRawOver = makeCtx('http://x/r', {
      method: 'POST',
      headers: { 'content-length': '6' },
      body: 'hello!'
    });
    (cRawOver.req as any)[TRUSTED_FRAMING] = true;
    await expect(cRawOver.rawBytes(5)).rejects.toMatchObject({ status: 413 });

    const cRawEmpty = makeCtx('http://x/r', { method: 'GET' });
    expect((await cRawEmpty.rawBytes(5)).byteLength).toBe(0);

    const cRawZeroCl = makeCtx('http://x/r', {
      method: 'POST',
      headers: { 'content-length': '0' },
      body: ''
    });
    (cRawZeroCl.req as any)[TRUSTED_FRAMING] = true;
    expect(await cRawZeroCl.rawText(5)).toBe('');

    const cRawUntrusted = makeCtx('http://x/r', { method: 'POST', body: 'abc' });
    expect(await cRawUntrusted.rawText(3)).toBe('abc');
    await expect(cRawUntrusted.rawBytes(2)).rejects.toMatchObject({ status: 413 });

    // Rejecting body stream with 413 and throwOnSyntaxError=false must still throw 413
    const cReject413 = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '1234567890'
    });
    await expect(cReject413.jsonBody(4, false)).rejects.toMatchObject({ status: 413 });

    // parseStrictNonNegInt char code boundaries '0' (48) and '9' (57) and '/' (47) and ':' (58)
    for (const bad of ['4/2', '4:2', '9a']) {
      const cb = makeCtx('http://x/j', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': bad },
        body: '{"n":0}'
      });
      (cb.req as any)[TRUSTED_FRAMING] = true;
      expect(await cb.jsonBody(10)).toEqual({ n: 0 });
    }
    const c09 = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '10' },
      body: '{"n":1234}'
    });
    (c09.req as any)[TRUSTED_FRAMING] = true;
    expect(await c09.jsonBody(10)).toEqual({ n: 1234 });

    // _parseAndSanitizeJson exact boundary: text.length === maxBytes and byteLength === maxBytes
    const cExactUtf8 = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '"ລ"' // 5 UTF-8 bytes, 3 chars (3*3=9 > 5)
    });
    expect(await cExactUtf8.jsonBody(5)).toBe('ລ');

    // Trusted framing with rejecting .text()
    const cFailText = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '4' },
      body: '{}'
    });
    (cFailText.req as any)[TRUSTED_FRAMING] = true;
    Object.defineProperty(cFailText.req, 'text', { value: () => Promise.reject(new Error('boom')) });
    expect(await cFailText.jsonBody(10, false)).toBeNull();
    const cFailText413 = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': '4' },
      body: '{}'
    });
    (cFailText413.req as any)[TRUSTED_FRAMING] = true;
    Object.defineProperty(cFailText413.req, 'text', { value: () => Promise.reject(Object.assign(new Error('big'), { status: 413 })) });
    await expect(cFailText413.jsonBody(10, false)).rejects.toMatchObject({ status: 413 });
  });

  it('exercises json, send, html, text, bytes, setHeader, getHeader, user, redirect, problem, defer, and ip', async () => {
    // getHeader empty string -> undefined
    const cHdr = makeCtx('http://x/h', { headers: { 'x-empty': '', 'x-val': 'ok' } });
    expect(cHdr.getHeader('x-empty')).toBeUndefined();
    expect(cHdr.header('x-val')).toBe('ok');

    // setHeader CRLF/NUL sanitization and vary deduplication
    cHdr.setHeader('X-Bad\r\n\x00Name', 'v\r\n\x001');
    cHdr.setHeader('Vary', 'Origin, Accept-Encoding');
    cHdr.setHeader('Vary', 'origin, Accept-Encoding, , User-Agent');
    expect(cHdr._headers!['x-badname']).toBe('v1');
    expect(cHdr._headers!['vary']).toBe('Origin, Accept-Encoding, User-Agent');
    cHdr.setHeader('Vary', 'origin');
    expect(cHdr._headers!['vary']).toBe('Origin, Accept-Encoding, User-Agent');

    // user setter with undefined deletes
    cHdr.user = { id: 1 };
    expect(cHdr.user).toEqual({ id: 1 });
    cHdr.user = undefined;
    expect(cHdr.user).toBeUndefined();

    // send() exact 400 boundary
    expect((await makeCtx('http://x/').status(399).send('ok').json()).status).toBe('success');
    expect((await makeCtx('http://x/').status(400).send('no').json()).status).toBe('error');

    // json() with sync/async _rFilter, Response return, null-body statuses (204, 205, 304), custom content-type, cookies
    for (const st of [204, 205, 304]) {
      expect(makeCtx('http://x/').status(st).json({ a: 1 }).body).toBeNull();
      expect(makeCtx('http://x/').html('<p>x</p>', st).body).toBeNull();
      expect(makeCtx('http://x/').text('hi', st).body).toBeNull();
      expect(makeCtx('http://x/').bytes(new Uint8Array([1, 2]), 'application/octet-stream', st).body).toBeNull();
    }
    const cHtml200 = makeCtx('http://x/').html('<p>x</p>');
    expect(cHtml200.status).toBe(200);
    expect(await cHtml200.text()).toBe('<p>x</p>');
    const cText200 = makeCtx('http://x/').text('hi');
    expect(cText200.status).toBe(200);
    const cBytesCustom = makeCtx('http://x/').bytes(new Uint8Array([1]), 'image/png');
    expect(cBytesCustom.headers.get('content-type')).toBe('image/png');
    const cBytesPre = makeCtx('http://x/').setHeader('content-type', 'audio/mpeg').bytes(new Uint8Array([1]), 'image/png');
    expect(cBytesPre.headers.get('content-type')).toBe('audio/mpeg');
    const cBytes200 = makeCtx('http://x/').bytes(new Uint8Array([1, 2]));
    expect(cBytes200.headers.get('content-type')).toBe('application/octet-stream');

    // json() async _rFilter returning value (200, 201, with custom content-type, without headers) and returning Response
    const cAsyncFilt = makeCtx('http://x/');
    cAsyncFilt._rFilter = async (d) => ({ f: d.a });
    cAsyncFilt.setCookie('k', 'v');
    const rAF = await cAsyncFilt.json({ a: 1, secret: 2 });
    expect(rAF.status).toBe(200);
    expect(rAF.headers.getSetCookie().length).toBe(1);
    expect(await rAF.json()).toEqual({ f: 1 });

    const cAsyncFilt201 = makeCtx('http://x/').status(201).setHeader('content-type', 'application/vnd.test+json');
    cAsyncFilt201._rFilter = async (d) => d;
    const rAF201 = await cAsyncFilt201.json({ ok: true });
    expect(rAF201.status).toBe(201);
    expect(rAF201.headers.get('content-type')).toBe('application/vnd.test+json');

    const cAsyncFiltNoCt = makeCtx('http://x/').status(201).setHeader('x-t', '1');
    cAsyncFiltNoCt._rFilter = async (d) => d;
    const rAFNoCt = await cAsyncFiltNoCt.json({ ok: true });
    expect(rAFNoCt.headers.get('content-type')).toContain('application/json');

    const cAsyncFiltRes = makeCtx('http://x/');
    cAsyncFiltRes._rFilter = async () => new Response('raw', { status: 202 });
    expect((await cAsyncFiltRes.json({})).status).toBe(202);

    const cSyncFiltRes = makeCtx('http://x/');
    cSyncFiltRes._rFilter = () => new Response('raw', { status: 203 });
    expect(cSyncFiltRes.json({}).status).toBe(203);

    const cJsonNoCt = makeCtx('http://x/').setHeader('x-t', '1');
    expect(cJsonNoCt.json({ ok: true }).headers.get('content-type')).toContain('application/json');
    const cJsonWithCt = makeCtx('http://x/').setHeader('content-type', 'application/vnd.a+json');
    expect(cJsonWithCt.json({ ok: true }).headers.get('content-type')).toBe('application/vnd.a+json');

    // redirect CRLF guard
    expect(() => makeCtx('http://x/').redirect('/ok\r\nSet-Cookie: evil=1')).toThrow('Invalid redirect URL');

    // problem() string, options with empty type/title, explicit instance, URL without query, URL without slash after scheme
    const p1 = await makeCtx('http://x/api/v1?a=1').problem(404, 'missing').json();
    expect(p1).toEqual({ type: 'about:blank', title: 'Not Found', status: 404, detail: 'missing', instance: '/api/v1' });
    const p2 = await makeCtx('http://x/api/v2').problem(499, { type: '', title: '', instance: '/custom' }).json();
    expect(p2).toEqual({ type: 'about:blank', title: 'Error', status: 499, instance: '/custom' });
    const p3 = await makeCtx('http://x/noq').problem(400).json();
    expect(p3.instance).toBe('/noq');
    const cNoSlash = new Context(false);
    cNoSlash.req = { url: 'http://x', headers: new Headers() } as any;
    const p4 = await cNoSlash.problem(500).json();
    expect(p4.instance).toBeUndefined();

    // _runDefers nested sync & async drain + MAX_ROUNDS=32 cap
    const cDef = makeCtx('http://x/');
    let rounds = 0;
    cDef.defer(() => {
      if (rounds++ < 40) {
        cDef.defer(() => {});
      }
    });
    await cDef._runDefers();
    expect(rounds).toBeLessThanOrEqual(33);

    const cDefAsync = makeCtx('http://x/');
    const order: string[] = [];
    cDefAsync.defer(() => { order.push('d1'); });
    cDefAsync.defer(async () => {
      await Promise.resolve();
      order.push('d2');
      cDefAsync.defer(() => { order.push('d3'); });
    });
    await cDefAsync._runDefers();
    expect(order).toEqual(['d2', 'd1', 'd3']);

    // ip() with empty segment in XFF, x-real-ip, cf-connecting-ip, and no forwarded headers
    const cIp = makeCtx('http://x/', {
      headers: { 'x-forwarded-for': ' , 203.0.113.5 , 10.0.0.1' }
    }, ['10.0.0.1']);
    cIp._peerIp = '10.0.0.1';
    expect(cIp.ip).toBe('203.0.113.5');

    const cCf = makeCtx('http://x/', {
      headers: { 'x-real-ip': '   ', 'cf-connecting-ip': '198.51.100.7' }
    }, true);
    cCf._peerIp = '10.0.0.1';
    expect(cCf.ip).toBe('198.51.100.7');

    const cReal = makeCtx('http://x/', {
      headers: { 'x-real-ip': '198.51.100.9', 'cf-connecting-ip': '198.51.100.7' }
    }, true);
    cReal._peerIp = '10.0.0.1';
    expect(cReal.ip).toBe('198.51.100.9');

    const cNone = makeCtx('http://x/', {}, true);
    cNone._peerIp = '10.0.0.1';
    expect(cNone.ip).toBe('10.0.0.1');

    // BareJS end-to-end smoke ensuring setCookie/getSignedCookie integrate cleanly
    const app = new BareJS();
    app.get('/c', (ctx) => ctx.setCookie('sid', 'abc', { secret: 's3cret' }).text('ok'));
    expect((await app.fetch(new Request('http://x/c'))).headers.getSetCookie().length).toBe(1);
  });

  it('kills remaining boundary and guard mutants in context.ts', async () => {
    const mockReq = (opts: {
      url?: string;
      headers?: Record<string, string | null>;
      trusted?: boolean;
      bodyBytes?: Uint8Array;
      body?: ReadableStream<Uint8Array> | null;
      text?: () => Promise<string>;
      arrayBuffer?: () => Promise<ArrayBuffer>;
    }) => {
      const hdrs = opts.headers ?? {};
      const r: any = {
        url: opts.url ?? 'http://x/t',
        headers: { get: (k: string) => (k.toLowerCase() in hdrs ? hdrs[k.toLowerCase()] : null) },
        body: opts.body === undefined ? null : opts.body,
        bodyUsed: false,
        text: opts.text ?? (() => Promise.resolve('')),
        arrayBuffer: opts.arrayBuffer ?? (() => Promise.resolve(new ArrayBuffer(0)))
      };
      if (opts.trusted) r[TRUSTED_FRAMING] = true;
      if (opts.bodyBytes !== undefined) r[BODY_BYTES] = opts.bodyBytes;
      return r as Request;
    };

    // parseStrictNonNegInt: raw spaces (32) and tabs (9) bypassing Headers trim, plus exact '0' (48) and '9' (57)
    const cRawSp = new Context(false);
    cRawSp.req = mockReq({
      trusted: true,
      headers: { 'content-type': 'application/json', 'content-length': ' \t0\t ' },
      text: () => Promise.reject(new Error('must not call text'))
    });
    expect(await cRawSp.jsonBody(10)).toBeNull();

    const cRawTab = new Context(false);
    cRawTab.req = mockReq({
      trusted: true,
      headers: { 'content-length': '\t9 ' },
      body: null
    });
    await expect(cRawTab.rawBytes(8)).rejects.toMatchObject({ status: 413 });

    const cRawSpOnly = new Context(false);
    cRawSpOnly.req = mockReq({
      trusted: true,
      headers: { 'content-length': ' 9 ' },
      body: null
    });
    await expect(cRawSpOnly.rawBytes(8)).rejects.toMatchObject({ status: 413 });

    const cRawZero = new Context(false);
    cRawZero.req = mockReq({
      trusted: true,
      headers: { 'content-length': '0' },
      body: null,
      arrayBuffer: () => Promise.reject(new Error('must not call arrayBuffer'))
    });
    expect((await cRawZero.rawBytes(5)).byteLength).toBe(0);

    const cRawNine = new Context(false);
    cRawNine.req = mockReq({
      trusted: true,
      headers: { 'content-length': '9' },
      body: null
    });
    await expect(cRawNine.rawBytes(8)).rejects.toMatchObject({ status: 413 });

    const cRawZeroStream = new Context(false);
    cRawZeroStream.req = mockReq({
      trusted: true,
      headers: { 'content-length': '0' },
      body: new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array([65])); ctrl.close(); } }),
      arrayBuffer: () => Promise.reject(new Error('must not call arrayBuffer when len === 0'))
    });
    expect(await cRawZeroStream.rawText(5)).toBe('A');

    // rawText() fast path boundary: len === maxBytes, _rawBody reuse, and untrusted framing
    let abCalls = 0;
    const cRtExact = new Context(false);
    cRtExact.req = mockReq({
      trusted: true,
      headers: { 'content-length': '3' },
      body: new ReadableStream({ start(ctrl) { ctrl.error(new Error('must take arrayBuffer fast path')); } }),
      arrayBuffer: () => { abCalls++; return Promise.resolve(new Uint8Array([97, 98, 99]).buffer); }
    });
    expect(await cRtExact.rawText(3)).toBe('abc');
    expect(await cRtExact.rawText(3)).toBe('abc');
    expect(abCalls).toBe(1);

    // _trustedLength() rejects untrusted framing and transfer-encoding even when content-length is huge
    const cUntrusted = makeCtx('http://x/r', { method: 'POST', headers: { 'content-length': '999' }, body: 'hi' });
    expect(new TextDecoder().decode(await cUntrusted.rawBytes(10))).toBe('hi');

    const cTeOverride = new Context(false);
    cTeOverride.req = mockReq({
      trusted: true,
      headers: { 'content-length': '999', 'transfer-encoding': 'chunked' },
      body: new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array([104, 105])); ctrl.close(); } })
    });
    expect(new TextDecoder().decode(await cTeOverride.rawBytes(10))).toBe('hi');

    const cNoCl = new Context(false);
    cNoCl.req = mockReq({
      trusted: true,
      headers: {},
      body: new ReadableStream({ start(ctrl) { ctrl.enqueue(new Uint8Array([120])); ctrl.close(); } })
    });
    expect(new TextDecoder().decode(await cNoCl.rawBytes(10))).toBe('x');

    // _peerIp memoization and object _peerSource path
    const cPeer = makeCtx('http://x/p');
    cPeer._peerIpVal = '192.0.2.1';
    cPeer._peerSource = { requestIP: () => ({ address: '192.0.2.9' }) };
    expect(cPeer._peerIp).toBe('192.0.2.1');
    const cPeerObj = makeCtx('http://x/p');
    cPeerObj._peerSource = { requestIP: () => ({ address: '192.0.2.9' }) };
    expect(cPeerObj._peerIp).toBe('192.0.2.9');

    // queryAll without '?' must NOT slice the last character of the URL
    expect(makeCtx('http://x/a').queryAll('a')).toEqual([]);

    // getSignedCookie: inherited prototype key, non-string value, valid empty value (dotIdx === 0), and padded sig regex
    const emptySig = createHmac('sha256', 'sec').update('dot0=').digest('base64url');
    const valSig = createHmac('sha256', 'sec').update('tok=val').digest('base64url');
    const cSig = makeCtx('http://x/p', {
      headers: { cookie: `dot0=.${emptySig}; tok=val.${valSig}; pad=val.${valSig}=` }
    });
    expect(cSig.getSignedCookie('toString', 'sec')).toBeNull();
    expect(cSig.getSignedCookie('dot0', 'sec')).toBe('');
    expect(cSig.getSignedCookie('pad', 'sec')).toBeNull();
    expect(cSig.getSignedCookie('tok', 'sec')).toBe('val');
    cSig._cookies!['nonStr'] = 123 as any;
    expect(cSig.getSignedCookie('nonStr', 'sec')).toBeNull();
    cSig._cookies!['emptyStr'] = '';
    expect(cSig.getSignedCookie('emptyStr', 'sec')).toBeNull();

    // jsonBodySyncOrAsync: lied content-length > maxBytes (line 508), BODY_BYTES > maxBytes (517),
    // 413 with throwOnSyntaxError=false (525, 546), trusted fast-path exact lenNum === maxBytes (536) & sync return (541-542)
    const cLiedCl = new Context(false);
    cLiedCl.req = mockReq({
      headers: { 'content-type': 'application/json', 'content-length': '8' },
      bodyBytes: new Uint8Array(Buffer.from('{"a":1}')),
      body: new ReadableStream({ start(ctrl) { ctrl.close(); } })
    });
    expect(() => cLiedCl.jsonBodySyncOrAsync(7, false)).toThrow();

    const cHeldBig = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"a":1}'
    });
    (cHeldBig.req as any)[BODY_BYTES] = new Uint8Array(Buffer.from('{"a":123}'));
    expect(() => cHeldBig.jsonBodySyncOrAsync(7, false)).toThrow();

    const cHeldUtf8WithFalse = makeCtx('http://x/j', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '"ລາວ"'
    });
    (cHeldUtf8WithFalse.req as any)[BODY_BYTES] = new Uint8Array(Buffer.from('"ລາວ"'));
    expect(() => cHeldUtf8WithFalse.jsonBodySyncOrAsync(6, false)).toThrow();

    const cTrustedExactLen = new Context(false);
    cTrustedExactLen.req = mockReq({
      trusted: true,
      headers: { 'content-type': 'application/json', 'content-length': '7' },
      body: new ReadableStream({ start(ctrl) { ctrl.error(new Error('must not read stream')); } }),
      text: () => Promise.resolve('{"a":1}')
    });
    expect(await cTrustedExactLen.jsonBody(7)).toEqual({ a: 1 });

    const cTrusted413False = new Context(false);
    cTrusted413False.req = mockReq({
      trusted: true,
      headers: { 'content-type': 'application/json', 'content-length': '5' },
      text: () => Promise.resolve('"ລາ"')
    });
    await expect(cTrusted413False.jsonBody(5, false)).rejects.toMatchObject({ status: 413 });

    // setHeader individual \r, \n, \0 in both name and value
    const cSan = makeCtx('http://x/h');
    cSan.setHeader('X-R\rA', 'v\r1');
    cSan.setHeader('X-N\nA', 'v\n1');
    cSan.setHeader('X-Z\x00A', 'v\x001');
    expect(cSan._headers!['x-ra']).toBe('v1');
    expect(cSan._headers!['x-na']).toBe('v1');
    expect(cSan._headers!['x-za']).toBe('v1');

    // ctx.user = undefined must delete the key from _store (not store undefined)
    const cUsr = makeCtx('http://x/u');
    cUsr.user = { id: 42 };
    cUsr.user = undefined;
    expect(cUsr._store!.has('user')).toBe(false);

    // _runDefers exact MAX_ROUNDS = 32 cap (both sync loop and async continuation loop)
    const cDefSync = makeCtx('http://x/');
    let syncRounds = 0;
    const syncSelf = () => {
      syncRounds++;
      cDefSync.defer(syncSelf);
    };
    cDefSync.defer(syncSelf);
    cDefSync._runDefers();
    expect(syncRounds).toBe(32);

    const cDefAsyncCap = makeCtx('http://x/');
    let asyncRounds = 0;
    const asyncSelf = () => {
      asyncRounds++;
      cDefAsyncCap.defer(asyncSelf);
    };
    cDefAsyncCap.defer(async () => {
      asyncRounds++;
      await Promise.resolve();
      cDefAsyncCap.defer(asyncSelf);
    });
    await cDefAsyncCap._runDefers();
    expect(asyncRounds).toBe(32);

    // requestId caching when no header is supplied
    const cAutoId = makeCtx('http://x/');
    const firstId = cAutoId.requestId;
    expect(cAutoId.requestId).toBe(firstId);

    // ctx.ip empty segment between trusted proxy and client IP
    const cXff = makeCtx('http://x/', {
      headers: { 'x-forwarded-for': '203.0.113.5, , 10.0.0.1' }
    }, ['10.0.0.1']);
    cXff._peerIp = '10.0.0.1';
    expect(cXff.ip).toBe('203.0.113.5');
  });
});
