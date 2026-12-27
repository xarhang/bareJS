import { describe, test, expect } from 'bun:test';
import { Type, FormatRegistry } from '@sinclair/typebox';
import { z } from 'zod';
import { realpathSync, mkdtempSync, mkdirSync, writeFileSync, symlinkSync, unlinkSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { parse, join } from 'node:path';
import { tmpdir } from 'node:os';

import { BareJS as Bare } from '../src/core/bare';
import {
  typebox,
  native,
  zod,
  standard,
  compileSingleSchema,
  createResponseFilter,
  coerceFields,
  schemaValidator,
  type StandardSchemaV1
} from '../src/security/validators';
import { DEFAULT_FORMATS, compileNativeCheck } from '../src/security/native-schema';
import { createProjectorEngine } from '../src/security/response-projector';
import { cache, type CacheLike } from '../src/utils/cache';
import { compress } from '../src/utils/compress';
import { etag } from '../src/utils/etag';
import { file } from '../src/utils/file';
import { staticFile } from '../src/utils/static';
import { jsx, Suspense, renderToString, renderToReadableStream, streamResponse, JSX_BRAND } from '../src/utils/jsx';
import { toSSG } from '../src/utils/ssg';

describe('Phase 14 Squad 5 — 34 Audit Findings Regression Suite', () => {
  // =========================================================================
  // 1. src/security/validators.ts (4 findings)
  // =========================================================================
  describe('1. src/security/validators.ts', () => {
    test('#1.1 [HIGH]: NUMERIC_RE is linear-time (no ReDoS) and caps string length <= 128', () => {
      const schema = Type.Object({ n: Type.Number() });

      // Valid numeric strings still coerce cleanly
      expect(coerceFields({ n: '42' }, schema).n).toBe(42);
      expect(coerceFields({ n: ' -3.14e2 ' }, schema).n).toBe(-314);
      expect(coerceFields({ n: '.5' }, schema).n).toBe(0.5);
      expect(coerceFields({ n: '10.' }, schema).n).toBe(10);

      // Pathological ReDoS payload completes in well under 50ms and does not coerce
      const evil1 = '1'.repeat(100_000) + 'a';
      const evil2 = ' '.repeat(100_000) + '1.a';
      const t0 = performance.now();
      expect(coerceFields({ n: evil1 }, schema).n).toBe(evil1);
      expect(coerceFields({ n: evil2 }, schema).n).toBe(evil2);
      const elapsed = performance.now() - t0;
      expect(elapsed).toBeLessThan(100);

      // Strings > 128 chars are rejected by length cap
      const overCap = '0'.repeat(129);
      expect(coerceFields({ n: overCap }, schema).n).toBe(overCap);
    });

    test('#1.2 [MEDIUM]: compileSingleSchema supports async Zod schemas (safeParseAsync fallback)', async () => {
      const asyncZod = z.object({
        name: z.string().refine(async (v) => v !== 'banned', 'Name is banned')
      });
      const check = compileSingleSchema(asyncZod);

      const okRes = await check({ name: 'alice' });
      expect(okRes.ok).toBe(true);
      expect(okRes.data).toEqual({ name: 'alice' });

      const badRes = await check({ name: 'banned' });
      expect(badRes.ok).toBe(false);

      // Also works inside schemaValidator query validation
      const app = new Bare();
      app.get('/check', { query: asyncZod }, (ctx) => ({ ok: true, name: ctx.query.name }));
      const r1 = await app.fetch(new Request('http://localhost/check?name=alice'));
      expect(r1.status).toBe(200);
      const r2 = await app.fetch(new Request('http://localhost/check?name=banned'));
      expect(r2.status).toBe(400);
    });

    test('#1.3 [MEDIUM]: compileSingleSchema wraps synchronous Standard Schema throws and fails closed', () => {
      const throwingStd: StandardSchemaV1 = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate() {
            throw new Error('sync boom');
          }
        }
      };
      const check = compileSingleSchema(throwingStd);
      const res = check({ any: 1 }) as { ok: boolean; error?: any };
      expect(res.ok).toBe(false);
      expect(res.error?.message).toBe('Validation failed');
    });

    test('#1.4 [LOW]: standalone typebox/native/zod/standard middlewares do not swallow downstream next() throws as 400', async () => {
      const tbMw = typebox(Type.Object({ a: Type.Number() }));
      const natMw = native({ type: 'object', properties: { a: { type: 'number' } } });
      const zodMw = zod(z.object({ a: z.number() }));
      const stdMw = standard({
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: (v) => ({ value: v })
        }
      });

      const makeReq = () =>
        new Request('http://localhost/test', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ a: 1 })
        });

      const boomNext = async () => {
        throw new Error('DOWNSTREAM_BOOM');
      };

      await expect(tbMw(makeReq() as any, boomNext)).rejects.toThrow('DOWNSTREAM_BOOM');
      await expect(natMw(makeReq() as any, boomNext)).rejects.toThrow('DOWNSTREAM_BOOM');
      await expect(zodMw(makeReq() as any, boomNext)).rejects.toThrow('DOWNSTREAM_BOOM');
      await expect(stdMw(makeReq() as any, boomNext)).rejects.toThrow('DOWNSTREAM_BOOM');
    });
  });

  // =========================================================================
  // 2. src/security/native-schema.ts (7 findings)
  // =========================================================================
  describe('2. src/security/native-schema.ts', () => {
    test('#2.1 [HIGH]: DEFAULT_FORMATS.email is linear-time (no ReDoS) and validates accurately', () => {
      const emailFn = DEFAULT_FORMATS.email!;
      expect(emailFn('user@example.com')).toBe(true);
      expect(emailFn('a.b+c@sub.domain.co.uk')).toBe(true);
      expect(emailFn('invalid')).toBe(false);
      expect(emailFn('a@b')).toBe(false);
      expect(emailFn('a@@b.com')).toBe(false);
      expect(emailFn('a@.com')).toBe(false);
      expect(emailFn('a@b..com')).toBe(false);
      expect(emailFn('a'.repeat(65) + '@example.com')).toBe(false);

      // ReDoS stress input completes immediately
      const evil = 'a@' + 'a.'.repeat(50_000);
      const t0 = performance.now();
      expect(emailFn(evil)).toBe(false);
      expect(performance.now() - t0).toBeLessThan(50);
    });

    test('#2.2 [HIGH]: uniqueItems uses O(N) Set fast-path for primitives and deep-equal for objects', () => {
      const check = compileNativeCheck({
        type: 'array',
        uniqueItems: true
      });

      // 20,000 unique primitives completes in linear time
      const big = Array.from({ length: 20_000 }, (_, i) => i);
      const t0 = performance.now();
      expect(check(big).ok).toBe(true);
      expect(performance.now() - t0).toBeLessThan(200);

      // Duplicate primitives, -0 vs 0, type distinction, and deep objects
      expect(check([1, 2, 1]).ok).toBe(false);
      expect(check([0, -0]).ok).toBe(false);
      expect(check([1, '1', true, 'true', null, 'null']).ok).toBe(true);
      expect(check([{ a: 1 }, { a: 1 }]).ok).toBe(false);
      expect(check([{ a: 1 }, { a: 2 }]).ok).toBe(true);
    });

    test('#2.3 [MEDIUM]: multipleOf rejects large-number bypasses and preserves decimal precision', () => {
      const checkCent = compileNativeCheck({ type: 'number', multipleOf: 0.01 });
      expect(checkCent(5000000.004).ok).toBe(false);
      expect(checkCent(5000000.01).ok).toBe(true);

      const checkOne = compileNativeCheck({ type: 'number', multipleOf: 1 });
      expect(checkOne(500000000.4).ok).toBe(false);
      expect(checkOne(500000000).ok).toBe(true);

      const checkTenth = compileNativeCheck({ type: 'number', multipleOf: 0.1 });
      expect(checkTenth(0.3).ok).toBe(true);
      expect(checkTenth(0.31).ok).toBe(false);
    });

    test('#2.4 [MEDIUM]: strict DEFAULT_FORMATS for ipv6, time, date, and date-time', () => {
      // ipv6
      const ipv6 = DEFAULT_FORMATS.ipv6!;
      expect(ipv6('::')).toBe(true);
      expect(ipv6('::1')).toBe(true);
      expect(ipv6('2001:db8::1')).toBe(true);
      expect(ipv6('2001:0db8:85a3:0000:0000:8a2e:0370:7334')).toBe(true);
      expect(ipv6('::ffff:192.0.2.128')).toBe(true);
      expect(ipv6(':')).toBe(false);
      expect(ipv6(':::::')).toBe(false);
      expect(ipv6('deadbeef:')).toBe(false);
      expect(ipv6('1::2::3')).toBe(false);
      expect(ipv6('12345::1')).toBe(false);
      expect(ipv6('1:2:3')).toBe(false);
      expect(ipv6('1:2:3:4:5:6:7:8::')).toBe(false);

      // time
      const time = DEFAULT_FORMATS.time!;
      expect(time('00:00:00')).toBe(true);
      expect(time('23:59:59.123Z')).toBe(true);
      expect(time('12:30:45+05:30')).toBe(true);
      expect(time('24:00:00')).toBe(false);
      expect(time('12:60:00')).toBe(false);
      expect(time('12:30:60')).toBe(false);
      expect(time('12:30:45+25:00')).toBe(false);

      // date
      const date = DEFAULT_FORMATS.date!;
      expect(date('2026-02-28')).toBe(true);
      expect(date('2024-02-29')).toBe(true);
      expect(date('2026-02-29')).toBe(false);
      expect(date('2026-02-31')).toBe(false);
      expect(date('2026-04-31')).toBe(false);

      // date-time
      const dt = DEFAULT_FORMATS['date-time']!;
      expect(dt('2026-02-28T23:59:59Z')).toBe(true);
      expect(dt('2024-02-29T12:00:00+02:00')).toBe(true);
      expect(dt('2026-02-31T12:00:00Z')).toBe(false);
      expect(dt('2026-02-28T25:00:00Z')).toBe(false);
    });

    test('#2.5 [MEDIUM]: validateJsonSchemaNode falls back to DEFAULT_FORMATS when FormatRegistry lacks format', () => {
      const saved = FormatRegistry.Get('email');
      try {
        FormatRegistry.Delete('email');
        expect(FormatRegistry.Has('email')).toBe(false);
        const check = compileNativeCheck({
          type: 'object',
          properties: { email: { type: 'string', format: 'email' } },
          required: ['email']
        });
        expect(check({ email: 'not-an-email' }).ok).toBe(false);
        expect(check({ email: 'good@example.com' }).ok).toBe(true);
      } finally {
        if (saved) FormatRegistry.Set('email', saved);
      }
    });

    test('#2.6 [LOW]: boolean false subschemas fail closed and NaN/Infinity rejected on untyped numeric constraints', () => {
      const checkBool = compileNativeCheck({
        type: 'object',
        properties: { forbidden: false },
        required: []
      });
      expect(checkBool({}).ok).toBe(true);
      expect(checkBool({ forbidden: 'x' }).ok).toBe(false);

      const checkTopFalse = compileNativeCheck(false);
      expect(checkTopFalse({}).ok).toBe(false);

      const checkUntypedNum = compileNativeCheck({
        type: 'object',
        properties: { n: { minimum: 0, maximum: 100 } },
        required: ['n']
      });
      expect(checkUntypedNum({ n: 50 }).ok).toBe(true);
      expect(checkUntypedNum({ n: Number.NaN }).ok).toBe(false);
      expect(checkUntypedNum({ n: Number.POSITIVE_INFINITY }).ok).toBe(false);
      expect(checkUntypedNum({ n: Number.NEGATIVE_INFINITY }).ok).toBe(false);
    });

    test('#2.7 [LOW]: compileNativeCheck allows non-object values for top-level enum / const without type', () => {
      const enumCheck = compileNativeCheck({ enum: ['a', 'b', 42] });
      expect(enumCheck('a').ok).toBe(true);
      expect(enumCheck(42).ok).toBe(true);
      expect(enumCheck('c').ok).toBe(false);

      const constCheck = compileNativeCheck({ const: 'exact' });
      expect(constCheck('exact').ok).toBe(true);
      expect(constCheck('other').ok).toBe(false);
    });
  });

  // =========================================================================
  // 3. src/security/response-projector.ts (6 findings)
  // =========================================================================
  describe('3. src/security/response-projector.ts', () => {
    const { compileProjector } = createProjectorEngine({
      compileSingleSchema,
      unwrapSchema: (s) => s
    });

    test('#3.1 [CRITICAL]: anyOf/oneOf/allOf containing arrays project every element (no secret leak or stripUnknown bypass)', async () => {
      const unionArrSchema = Type.Union([
        Type.Array(Type.Object({ id: Type.String() })),
        Type.Null()
      ]);

      const filter = createResponseFilter(unionArrSchema);
      const out = filter([{ id: '1', passwordHash: 'SECRET' }, { id: '2', apiKey: 'LEAK' }]);
      expect(out).toEqual([{ id: '1' }, { id: '2' }]);
      expect(filter(null)).toBeNull();

      // stripUnknown: true on request body
      const app = new Bare();
      app.post(
        '/items',
        { body: unionArrSchema, stripUnknown: true },
        (ctx) => ({ received: ctx.body })
      );
      const res = await app.fetch(
        new Request('http://localhost/items', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify([{ id: 'x', isAdmin: true }])
        })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ received: [{ id: 'x' }] });

      // allOf with array
      const allOfArr = {
        allOf: [
          { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
          { minItems: 1 }
        ]
      };
      const proj = compileProjector(allOfArr)!;
      expect(proj([{ id: '1', secret: 'nope' }])).toEqual([{ id: '1' }]);
    });

    test('#3.2 [HIGH]: nullable array types and untyped array schemas are projected cleanly', () => {
      const nullableArrSchema = {
        type: 'object',
        properties: {
          tags: {
            type: ['array', 'null'],
            items: { type: 'object', properties: { name: { type: 'string' } } }
          },
          untyped: {
            items: { type: 'object', properties: { code: { type: 'number' } } }
          }
        }
      };
      const proj = compileProjector(nullableArrSchema)!;
      expect(
        proj({
          tags: [{ name: 'a', secret: 'x' }],
          untyped: [{ code: 7, leak: 'y' }],
          extra: 1
        })
      ).toEqual({
        tags: [{ name: 'a' }],
        untyped: [{ code: 7 }]
      });
      expect(proj({ tags: null, untyped: [] })).toEqual({ tags: null, untyped: [] });

      // Top-level nullable & untyped arrays
      const topNullable = compileProjector({
        type: ['array', 'null'],
        items: { type: 'object', properties: { id: { type: 'string' } } }
      })!;
      expect(topNullable([{ id: '1', secret: 's' }])).toEqual([{ id: '1' }]);
      expect(topNullable(null)).toBeNull();
    });

    test('#3.3 [MEDIUM]: allOf containing nested anyOf/oneOf preserves matching union-branch fields while stripping secrets', () => {
      const schema = {
        allOf: [
          { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          {
            anyOf: [
              { type: 'object', properties: { email: { type: 'string' } }, required: ['email'] },
              { type: 'object', properties: { phone: { type: 'string' } }, required: ['phone'] }
            ]
          }
        ]
      };
      const proj = compileProjector(schema)!;
      expect(proj({ id: 'u1', email: 'a@b.c', secret: 'hidden' })).toEqual({ id: 'u1', email: 'a@b.c' });
      expect(proj({ id: 'u2', phone: '555', secret: 'hidden' })).toEqual({ id: 'u2', phone: '555' });
    });

    test('#3.4 [MEDIUM]: oneOf rejects multi-branch matches with 500 instead of silently stripping to 1 branch', () => {
      const oneOfSchema = {
        oneOf: [
          { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
          { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] }
        ]
      };
      const filter = createResponseFilter(oneOfSchema);

      // Single branch match projects cleanly and strips unknown keys
      expect(filter({ a: 1, secret: 'x' })).toEqual({ a: 1 });

      // Multi-branch match MUST fail with 500 Response
      const multiRes = filter({ a: 1, b: 2 });
      expect(multiRes).toBeInstanceOf(Response);
      expect((multiRes as Response).status).toBe(500);
    });

    test('#3.5 [LOW]: depth > 20 falls back to projectWithSchema and still strips nested secrets', () => {
      let deepSchema: any = {
        type: 'object',
        properties: { safe: { type: 'string' } },
        required: ['safe']
      };
      let deepVal: any = { safe: 'ok', secret: 'MUST_STRIP' };
      for (let i = 0; i < 24; i++) {
        deepSchema = {
          type: 'object',
          properties: { child: deepSchema },
          required: ['child']
        };
        deepVal = { child: deepVal, extra: 'drop' };
      }
      const proj = compileProjector(deepSchema)!;
      const out = proj(deepVal);
      let cur = out;
      for (let i = 0; i < 24; i++) {
        expect(cur.extra).toBeUndefined();
        cur = cur.child;
      }
      expect(cur).toEqual({ safe: 'ok' });
    });

    test('#3.6 [LOW]: invalid regex in patternProperties is refused when the schema is compiled', () => {
      const schema = {
        type: 'object',
        patternProperties: {
          '[invalid(': { type: 'string' },
          '^ok_': { type: 'string' }
        }
      };
      expect(() => compileProjector(schema)).toThrow(/regular expression/i);
    });
  });

  // =========================================================================
  // 4. src/utils/cache.ts (3 findings)
  // =========================================================================
  describe('4. src/utils/cache.ts', () => {
    const createMemoryCache = (): { store: CacheLike; keys: string[]; puts: number } => {
      const map = new Map<string, Response>();
      const tracker = {
        keys: [] as string[],
        puts: 0,
        store: {
          async match(req: Request | string) {
            const k = typeof req === 'string' ? req : req.url;
            const found = map.get(k);
            return found ? found.clone() : undefined;
          },
          async put(req: Request | string, res: Response) {
            const k = typeof req === 'string' ? req : req.url;
            tracker.keys.push(k);
            tracker.puts++;
            map.set(k, res.clone());
          }
        }
      };
      return tracker;
    };

    test('#4.1 [HIGH]: Vary: * and unkeyed response Vary headers (e.g. Vary: Origin) are never cached', async () => {
      const mem1 = createMemoryCache();
      const app1 = new Bare();
      app1.use(cache({ cache: mem1.store, wait: true }));
      app1.get('/star', () => new Response('secret', { headers: { Vary: '*' } }));
      app1.get('/cors-added', () => new Response('cross-origin', { headers: { Vary: 'Origin' } }));

      const r1 = await app1.fetch(new Request('http://localhost/star'));
      expect(await r1.text()).toBe('secret');
      expect(mem1.puts).toBe(0);

      const r2 = await app1.fetch(new Request('http://localhost/cors-added', { headers: { Origin: 'https://a.test' } }));
      expect(await r2.text()).toBe('cross-origin');
      expect(mem1.puts).toBe(0);
    });

    test('#4.2 [MEDIUM]: Cache-Control: no-cache responses are treated as uncacheable', async () => {
      const mem = createMemoryCache();
      const app = new Bare();
      app.use(cache({ cache: mem.store, wait: true }));
      app.get('/revalidate', () => new Response('fresh', { headers: { 'Cache-Control': 'no-cache' } }));

      const r = await app.fetch(new Request('http://localhost/revalidate'));
      expect(await r.text()).toBe('fresh');
      expect(mem.puts).toBe(0);
    });

    test('#4.3 [MEDIUM]: Vary header values are percent-encoded before joining with & (no collision)', async () => {
      const mem = createMemoryCache();
      let counter = 0;
      const app = new Bare();
      app.use(cache({ cache: mem.store, vary: ['X-A', 'X-B'], wait: true }));
      app.get('/v', () => new Response(`res-${++counter}`));

      const r1 = await app.fetch(new Request('http://localhost/v', { headers: { 'X-A': 'foo&x-b=bar', 'X-B': 'baz' } }));
      const r2 = await app.fetch(new Request('http://localhost/v', { headers: { 'X-A': 'foo', 'X-B': 'bar&x-b=baz' } }));

      expect(await r1.text()).toBe('res-1');
      expect(await r2.text()).toBe('res-2');
      expect(mem.keys.length).toBe(2);
      expect(mem.keys[0]).not.toBe(mem.keys[1]);
    });
  });

  // =========================================================================
  // 5. src/utils/compress.ts (1 finding)
  // =========================================================================
  describe('5. src/utils/compress.ts', () => {
    test('#5.1 [HIGH]: skips streaming-branded responses and streams pass-through when chunked body exceeds maxSize', async () => {
      const app = new Bare();
      app.use(compress({ minSize: 10, maxSize: 100, encodings: ['gzip'] }));

      app.get('/branded', () => {
        const res = new Response('x'.repeat(50), { headers: { 'content-type': 'text/plain' } });
        (res as any)[Symbol.for('barejs.streaming')] = true;
        return res;
      });

      let chunksProduced = 0;
      app.get('/big-stream', () => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            for (let i = 0; i < 10; i++) {
              chunksProduced++;
              controller.enqueue(enc.encode('a'.repeat(30)));
            }
            controller.close();
          }
        });
        return new Response(stream, { headers: { 'content-type': 'text/plain' } });
      });

      const r1 = await app.fetch(new Request('http://localhost/branded', { headers: { 'accept-encoding': 'gzip' } }));
      expect(r1.headers.get('content-encoding')).toBeNull();
      expect(await r1.text()).toBe('x'.repeat(50));

      // Streaming body > maxSize without Content-Length passes through uncompressed with ALL bytes intact
      const r2 = await app.fetch(new Request('http://localhost/big-stream', { headers: { 'accept-encoding': 'gzip' } }));
      expect(r2.headers.get('content-encoding')).toBeNull();
      expect(await r2.text()).toBe('a'.repeat(300));
      expect(chunksProduced).toBe(10);
    });
  });

  // =========================================================================
  // 6. src/utils/etag.ts (1 finding)
  // =========================================================================
  describe('6. src/utils/etag.ts', () => {
    test('#6.1 [MEDIUM]: etag enforces maxSize incrementally without OOMing and passes through ReadableStream', async () => {
      const app = new Bare();
      app.use(etag({ maxSize: 64 }));

      app.get('/small', () => new Response('hello world', { headers: { 'content-type': 'text/plain' } }));
      app.get('/big-cl', () => new Response('x'.repeat(100), {
        headers: { 'content-type': 'text/plain', 'content-length': '100' }
      }));
      app.get('/big-stream', () => {
        const enc = new TextEncoder();
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= 5) {
              controller.close();
              return;
            }
            sent++;
            controller.enqueue(enc.encode('b'.repeat(30)));
          }
        });
        return new Response(stream, { headers: { 'content-type': 'text/plain' } });
      });

      const rSmall = await app.fetch(new Request('http://localhost/small'));
      expect(rSmall.headers.get('etag')).toBeTruthy();

      const rBigCl = await app.fetch(new Request('http://localhost/big-cl'));
      expect(rBigCl.headers.get('etag')).toBeNull();
      expect(await rBigCl.text()).toBe('x'.repeat(100));

      const rBigStream = await app.fetch(new Request('http://localhost/big-stream'));
      expect(rBigStream.headers.get('etag')).toBeNull();
      expect(await rBigStream.text()).toBe('b'.repeat(150));
    });
  });

  // =========================================================================
  // 7. src/utils/file.ts (5 findings)
  // =========================================================================
  describe('7. src/utils/file.ts', () => {
    test('#7.1-#7.5: RFC 5987 Unicode download, lowercase custom headers, strict Range, HEAD null body, root="/"', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'barejs-file-p14-'));
      const fpath = join(dir, 'sample.txt');
      writeFileSync(fpath, '0123456789abcdef');
      try {
        // #7.1 Non-ASCII download filename uses ASCII fallback + RFC 5987 filename*
        const rUni = file(fpath, { download: '日本語レポート.txt' });
        expect(rUni.status).toBe(200);
        const cd = rUni.headers.get('content-disposition') || '';
        expect(cd).toContain('attachment; filename="');
        expect(cd).toContain("filename*=UTF-8''");
        expect(cd).toContain(encodeURIComponent('日本語レポート.txt'));

        // #7.2 Lowercase keys from options.headers override content-type cleanly
        const rHdr = file(fpath, { headers: { 'Content-Type': 'text/custom-type' } });
        expect(rHdr.headers.get('content-type')).toBe('text/custom-type');

        // #7.3 Strict Range validation rejects floats, hex, Infinity, -0 with 416
        for (const badRange of ['bytes=0-1.5', 'bytes=0x0-5', 'bytes=0-Infinity', 'bytes=-0', 'bytes=-']) {
          const rBad = file(fpath, {
            request: new Request('http://localhost/f', { headers: { Range: badRange } })
          });
          expect(rBad.status).toBe(416);
        }
        // Valid range still works
        const rOkRange = file(fpath, {
          request: new Request('http://localhost/f', { headers: { Range: 'bytes=0-3' } })
        });
        expect(rOkRange.status).toBe(206);
        expect(await rOkRange.text()).toBe('0123');

        // #7.4 HEAD request returns null body with intact Content-Length
        const rHead = file(fpath, {
          request: new Request('http://localhost/f', { method: 'HEAD' })
        });
        expect(rHead.status).toBe(200);
        expect(rHead.headers.get('content-length')).toBe('16');
        expect(await rHead.text()).toBe('');

        const rHeadRange = file(fpath, {
          request: new Request('http://localhost/f', { method: 'HEAD', headers: { Range: 'bytes=0-3' } })
        });
        expect(rHeadRange.status).toBe(206);
        expect(rHeadRange.headers.get('content-length')).toBe('4');
        expect(await rHeadRange.text()).toBe('');

        // #7.5 { root: '/' } works cleanly without 403
        const real = realpathSync.native(fpath);
        const rRoot = file(real, { root: parse(real).root });
        expect(rRoot.status).toBe(200);
        expect(await rRoot.text()).toBe('0123456789abcdef');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  // =========================================================================
  // 8. src/utils/static.ts (2 findings)
  // =========================================================================
  describe('8. src/utils/static.ts', () => {
    test('#8.1 [HIGH] & #8.2 [LOW]: metaCache re-verifies realpath against symlink-swap escape & weak If-None-Match', async () => {
      const base = mkdtempSync(join(tmpdir(), 'barejs-static-p14-'));
      const pubDir = join(base, 'public');
      const secretFile = join(base, 'secret.txt');
      mkdirSync(pubDir, { recursive: true });
      const targetFile = join(pubDir, 'hello.txt');
      writeFileSync(targetFile, 'public-content');
      writeFileSync(secretFile, 'TOP-SECRET-DATA');

      try {
        const app = new Bare();
        app.use(staticFile(pubDir, { cacheMetadata: { ttlMs: 60_000 } }));

        // 1. Prime metaCache
        const r1 = await app.fetch(new Request('http://localhost/hello.txt'));
        expect(r1.status).toBe(200);
        expect(await r1.text()).toBe('public-content');

        // #8.2 RFC 9110 §13.1.2 weak comparison: strong tag in If-None-Match matches weak ETag
        const tag = r1.headers.get('etag')!;
        expect(tag.startsWith('W/')).toBe(true);
        const strongTag = tag.slice(2);
        const r304 = await app.fetch(new Request('http://localhost/hello.txt', {
          headers: { 'If-None-Match': strongTag }
        }));
        expect(r304.status).toBe(304);

        // #8.1 Symlink-swap attack within metaCache TTL MUST return 403, not secretFile!
        unlinkSync(targetFile);
        symlinkSync(secretFile, targetFile);
        const rSwap = await app.fetch(new Request('http://localhost/hello.txt'));
        expect(rSwap.status).toBe(403);
        expect(await rSwap.text()).not.toContain('TOP-SECRET-DATA');
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  });

  // =========================================================================
  // 9. src/utils/jsx.ts (3 findings)
  // =========================================================================
  describe('9. src/utils/jsx.ts', () => {
    test('#9.1 [CRITICAL]: JSON-parsed object with $$bareJsx: true cannot spoof JSX or inject <script>', async () => {
      const spoofed = JSON.parse(
        '{"$$bareJsx":true,"type":"script","props":{"dangerouslySetInnerHTML":{"__html":"alert(1)"}}}'
      );
      const html = await renderToString(jsx('div', { children: spoofed }));
      expect(html).not.toContain('<script>');
      expect(html).not.toContain('alert(1)');
      expect(html).toBe('<div>[object Object]</div>');

      // Real JSX nodes carry the Symbol JSX_BRAND
      const realNode = jsx('span', { children: 'safe' });
      expect((realNode as any)[JSX_BRAND]).toBe(true);
      expect(await renderToString(realNode)).toBe('<span>safe</span>');
    });

    test('#9.2 [HIGH]: rejecting <Suspense> children never cause unhandledRejection even when shell throws', async () => {
      const unhandled: any[] = [];
      const onUnhandled = (reason: any) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const FailingChild = async () => {
          await new Promise((r) => setTimeout(r, 10));
          throw new Error('suspense-child-failed');
        };
        const ThrowingSibling = () => {
          throw new Error('shell-failed');
        };

        const stream = renderToReadableStream(
          jsx('div', {
            children: [
              jsx(Suspense, { fallback: 'loading', children: jsx(FailingChild, {}) }),
              jsx(ThrowingSibling, {})
            ]
          })
        );

        const reader = stream.getReader();
        let caught: any = null;
        try {
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeTruthy();

        // Wait past FailingChild timer to ensure zero unhandledRejection events fired
        await new Promise((r) => setTimeout(r, 40));
        expect(unhandled.length).toBe(0);
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    test('#9.3 [MEDIUM]: streamResponse() is branded with barejs.streaming so etag() and compress() do not buffer it', async () => {
      const Slow = async () => {
        await new Promise((r) => setTimeout(r, 15));
        return jsx('p', { children: 'loaded-async-data '.repeat(100) });
      };
      const direct = streamResponse(jsx('div', { children: 'hi' }));
      expect((direct as any)[Symbol.for('barejs.streaming')]).toBe(true);

      const app = new Bare();
      app.use(compress({ minSize: 10, encodings: ['gzip'] }));
      app.use(etag());
      app.get('/ssr', () =>
        streamResponse(
          jsx('main', {
            children: jsx(Suspense, { fallback: jsx('span', { children: 'loading' }), children: jsx(Slow, {}) })
          })
        )
      );

      const res = await app.fetch(new Request('http://localhost/ssr', { headers: { 'accept-encoding': 'gzip' } }));
      expect(res.headers.get('etag')).toBeNull();
      expect(res.headers.get('content-encoding')).toBeNull();
      const body = await res.text();
      expect(body).toContain('loading');
      expect(body).toContain('loaded-async-data');
    });
  });

  // =========================================================================
  // 10. src/utils/ssg.ts (1 finding)
  // =========================================================================
  describe('10. src/utils/ssg.ts', () => {
    test('#10.1 [HIGH]: toSSG rejects symlinks at outPath (live or dangling) and escaping ancestor symlink dirs', async () => {
      const base = mkdtempSync(join(tmpdir(), 'barejs-ssg-p14-'));
      const outside = join(base, 'outside');
      const outDir = join(base, 'dist');
      mkdirSync(outside, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const victimFile = join(outside, 'victim.html');
      writeFileSync(victimFile, 'ORIGINAL');

      try {
        const app = new Bare();
        app.get('/about', () => new Response('<h1>OVERWRITTEN</h1>', { headers: { 'content-type': 'text/html' } }));
        app.get('/blog/post', () => new Response('<h1>ESCAPED</h1>', { headers: { 'content-type': 'text/html' } }));

        // Case A: live symlink at outPath
        symlinkSync(victimFile, join(outDir, 'about.html'));
        const resA = await toSSG(app, { dir: outDir, routes: ['/about'] });
        expect(resA.success).toBe(false);
        expect(readFileSync(victimFile, 'utf8')).toBe('ORIGINAL');
        unlinkSync(join(outDir, 'about.html'));

        // Case B: dangling symlink at outPath
        const danglingTarget = join(outside, 'dangling-new.html');
        symlinkSync(danglingTarget, join(outDir, 'about.html'));
        const resB = await toSSG(app, { dir: outDir, routes: ['/about'] });
        expect(resB.success).toBe(false);
        expect(existsSync(danglingTarget)).toBe(false);
        unlinkSync(join(outDir, 'about.html'));

        // Case C: ancestor symlink directory inside dir pointing outside
        symlinkSync(outside, join(outDir, 'blog'));
        const resC = await toSSG(app, { dir: outDir, routes: ['/blog/post'] });
        expect(resC.success).toBe(false);
        expect(existsSync(join(outside, 'post.html'))).toBe(false);
        unlinkSync(join(outDir, 'blog'));

        // Case D: legitimate write still succeeds cleanly
        const resOk = await toSSG(app, { dir: outDir, routes: ['/about', '/blog/post'] });
        expect(resOk.success).toBe(true);
        expect(readFileSync(join(outDir, 'about.html'), 'utf8')).toBe('<h1>OVERWRITTEN</h1>');
        expect(readFileSync(join(outDir, 'blog', 'post.html'), 'utf8')).toBe('<h1>ESCAPED</h1>');
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  });
});
