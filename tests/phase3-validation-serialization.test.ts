import { describe, it, expect } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import { BareJS } from '../src/core/bare';
import { DEFAULT_FORMATS, compileNativeCheck } from '../src/security/native-schema';
import { isStatusResponseMap, createProjectorEngine } from '../src/security/response-projector';
import { bareTransformer } from '../src/client/transformer';

describe('Phase 3: Validation & Serialization', () => {
  describe('1. Native JSON Schema Validator & Format Registry (src/security/native-schema.ts)', () => {
    it('validates all DEFAULT_FORMATS (email, uuid, uri, url, date-time, date, time, ipv4, ipv6, hostname)', () => {
      expect(DEFAULT_FORMATS.email!('user@example.com')).toBe(true);
      expect(DEFAULT_FORMATS.email!('not-an-email')).toBe(false);

      expect(DEFAULT_FORMATS.uuid!('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
      expect(DEFAULT_FORMATS.uuid!('not-a-uuid')).toBe(false);

      expect(DEFAULT_FORMATS.uri!('https://barejs.dev/docs')).toBe(true);
      expect(DEFAULT_FORMATS.uri!('not a uri')).toBe(false);

      expect(DEFAULT_FORMATS.url!('https://barejs.dev')).toBe(true);
      expect(DEFAULT_FORMATS.url!('ftp://barejs.dev')).toBe(false);
      expect(DEFAULT_FORMATS.url!('not-url')).toBe(false);

      expect(DEFAULT_FORMATS['date-time']!('2026-12-09T10:30:00Z')).toBe(true);
      expect(DEFAULT_FORMATS['date-time']!('2026-13-99T99:99:99Z')).toBe(false);

      expect(DEFAULT_FORMATS.date!('2026-12-09')).toBe(true);
      expect(DEFAULT_FORMATS.date!('12/09/2026')).toBe(false);

      expect(DEFAULT_FORMATS.time!('10:30:00.123Z')).toBe(true);
      expect(DEFAULT_FORMATS.time!('invalid')).toBe(false);

      expect(DEFAULT_FORMATS.ipv4!('192.168.1.1')).toBe(true);
      expect(DEFAULT_FORMATS.ipv4!('999.1.1.1')).toBe(false);

      expect(DEFAULT_FORMATS.ipv6!('2001:db8::1')).toBe(true);
      expect(DEFAULT_FORMATS.ipv6!('192.168.1.1')).toBe(false);

      expect(DEFAULT_FORMATS.hostname!('api.barejs.dev')).toBe(true);
      expect(DEFAULT_FORMATS.hostname!('-bad-host-')).toBe(false);
    });

    it('enforces numeric bounds (minimum, maximum, exclusiveMinimum/Maximum, multipleOf, integer vs number)', () => {
      const check = compileNativeCheck({
        type: 'object',
        required: ['qty', 'price', 'step'],
        properties: {
          qty: { type: 'integer', minimum: 1, maximum: 10 },
          price: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 100 },
          step: { type: 'number', multipleOf: 0.5 }
        }
      });

      expect(check({ qty: 5, price: 10.5, step: 2.5 }).ok).toBe(true);
      expect(check({ qty: 1.5, price: 10, step: 1 }).ok).toBe(false); // integer violated
      expect(check({ qty: 0, price: 10, step: 1 }).ok).toBe(false); // minimum
      expect(check({ qty: 11, price: 10, step: 1 }).ok).toBe(false); // maximum
      expect(check({ qty: 5, price: 0, step: 1 }).ok).toBe(false); // exclusiveMinimum
      expect(check({ qty: 5, price: 100, step: 1 }).ok).toBe(false); // exclusiveMaximum
      expect(check({ qty: 5, price: 10, step: 1.3 }).ok).toBe(false); // multipleOf
    });

    it('enforces string, array (minItems/maxItems/uniqueItems/tuple), and object (minProperties/maxProperties/patternProperties/dependentRequired)', () => {
      const check = compileNativeCheck({
        type: 'object',
        required: [],
        minProperties: 1,
        maxProperties: 5,
        properties: {
          code: { type: 'string', minLength: 3, maxLength: 6, pattern: '^[A-Z]+$' },
          tags: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'string' } },
          pair: { type: 'array', items: [{ type: 'string' }, { type: 'integer' }] },
          creditCard: { type: 'string' },
          billingAddress: { type: 'string' }
        },
        patternProperties: { '^x-': { type: 'integer' } },
        dependentRequired: { creditCard: ['billingAddress'] }
      });

      expect(check({ code: 'ABC', tags: ['a', 'b'], pair: ['k', 1], 'x-flag': 7 }).ok).toBe(true);
      expect(check({}).ok).toBe(false); // minProperties
      expect(check({ code: 'AB' }).ok).toBe(false); // minLength
      expect(check({ code: 'ABCDEFG' }).ok).toBe(false); // maxLength
      expect(check({ code: 'abc' }).ok).toBe(false); // pattern
      expect(check({ tags: [] }).ok).toBe(false); // minItems
      expect(check({ tags: ['a', 'b', 'c', 'd'] }).ok).toBe(false); // maxItems
      expect(check({ tags: ['a', 'a'] }).ok).toBe(false); // uniqueItems
      expect(check({ pair: ['k', 'not-int'] }).ok).toBe(false); // tuple items
      expect(check({ 'x-flag': 'not-int' }).ok).toBe(false); // patternProperties
      expect(check({ creditCard: '4111' }).ok).toBe(false); // dependentRequired
    });

    it('enforces const, enum, not, allOf, anyOf, and oneOf combinators', () => {
      const check = compileNativeCheck({
        type: 'object',
        properties: {
          version: { const: 2 },
          role: { enum: ['admin', 'member'] },
          banned: { not: { const: 'root' } },
          id: { anyOf: [{ type: 'integer' }, { type: 'string', minLength: 2 }] },
          exact: { oneOf: [{ type: 'integer', multipleOf: 2 }, { type: 'integer', multipleOf: 3 }] },
          combined: { allOf: [{ type: 'integer', minimum: 5 }, { type: 'integer', maximum: 10 }] }
        }
      });

      expect(check({ version: 2, role: 'admin', banned: 'user', id: 'ab', exact: 4, combined: 7 }).ok).toBe(true);
      expect(check({ version: 1 }).ok).toBe(false); // const
      expect(check({ role: 'guest' }).ok).toBe(false); // enum
      expect(check({ banned: 'root' }).ok).toBe(false); // not
      expect(check({ id: 'a' }).ok).toBe(false); // anyOf
      expect(check({ exact: 6 }).ok).toBe(false); // oneOf matched BOTH 2 and 3
      expect(check({ combined: 12 }).ok).toBe(false); // allOf
    });
  });

  describe('2. TypeBox, Zod & Standard Schema v1 Route Validation (src/security/validators.ts)', () => {
    it('validates body, query, params, mixed-case headers, cookies, and returns structured 400 errors', async () => {
      const app = new BareJS();
      app.post(
        '/orgs/:orgId/members',
        {
          params: Type.Object({ orgId: Type.String({ pattern: '^[0-9]+$' }) }),
          query: Type.Object({ notify: Type.Optional(Type.String()) }),
          headers: Type.Object({ 'x-api-key': Type.String({ minLength: 4 }) }),
          cookies: Type.Object({ session: Type.String({ minLength: 3 }) }),
          body: z.object({
            email: z.string().email(),
            role: z.enum(['admin', 'viewer'])
          })
        },
        (ctx) => ctx.json({ ok: true, orgId: ctx.params.orgId, email: ctx.body.email })
      );

      // Valid request with mixed-case X-API-KEY header
      const okRes = await app.fetch(
        new Request('http://localhost/orgs/42/members?notify=yes', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Api-Key': 'secret-key',
            'cookie': 'session=abc123'
          },
          body: JSON.stringify({ email: 'dev@barejs.dev', role: 'admin' })
        })
      );
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true, orgId: '42', email: 'dev@barejs.dev' });

      // Invalid body returns structured 400 error
      const badBody = await app.fetch(
        new Request('http://localhost/orgs/42/members', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Api-Key': 'secret-key',
            'cookie': 'session=abc123'
          },
          body: JSON.stringify({ email: 'bad-email', role: 'superuser' })
        })
      );
      expect(badBody.status).toBe(400);
      const errJson = await badBody.json();
      expect(errJson.status).toBe('error');

      // Invalid param fails
      const badParam = await app.fetch(
        new Request('http://localhost/orgs/not-a-num/members', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Api-Key': 'secret-key',
            'cookie': 'session=abc123'
          },
          body: JSON.stringify({ email: 'dev@barejs.dev', role: 'admin' })
        })
      );
      expect(badParam.status).toBe(400);

      // Missing cookie fails
      const badCookie = await app.fetch(
        new Request('http://localhost/orgs/42/members', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Api-Key': 'secret-key'
          },
          body: JSON.stringify({ email: 'dev@barejs.dev', role: 'admin' })
        })
      );
      expect(badCookie.status).toBe(400);
    });

    it('supports stripUnknown: true on nested payloads and enforces maxBodySize 413', async () => {
      const app = new BareJS();
      app.post(
        '/profile',
        {
          stripUnknown: true,
          maxBodySize: 120,
          body: Type.Object({
            name: Type.String(),
            profile: Type.Object({
              bio: Type.String()
            })
          })
        },
        (ctx) => ctx.json(ctx.body)
      );

      // Mass-assignment fields stripped at both root and nested object
      const res = await app.fetch(
        new Request('http://localhost/profile', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Alice',
            isAdmin: true,
            profile: { bio: 'hi', role: 'root' }
          })
        })
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ name: 'Alice', profile: { bio: 'hi' } });

      // Oversized body -> 413
      const bigRes = await app.fetch(
        new Request('http://localhost/profile', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Alice', profile: { bio: 'x'.repeat(200) } })
        })
      );
      expect(bigRes.status).toBe(413);
    });

    it('supports async Standard Schema v1 validation and fails closed if validator throws', async () => {
      const asyncStdSchema = {
        '~standard': {
          version: 1,
          vendor: 'custom-async',
          validate: async (value: any) => {
            await new Promise((r) => setTimeout(r, 2));
            if (value?.crash) throw new Error('validator crashed');
            if (typeof value?.token === 'string' && value.token.startsWith('ok_')) {
              return { value: { token: value.token, verified: true } };
            }
            return { issues: [{ message: 'Invalid token prefix', path: ['token'] }] };
          }
        }
      };

      const app = new BareJS();
      app.post('/std', { body: asyncStdSchema as any }, (ctx) => ctx.json(ctx.body));

      const rOk = await app.fetch(
        new Request('http://localhost/std', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: 'ok_123' })
        })
      );
      expect(rOk.status).toBe(200);
      expect(await rOk.json()).toEqual({ token: 'ok_123', verified: true });

      const rFail = await app.fetch(
        new Request('http://localhost/std', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: 'bad_123' })
        })
      );
      expect(rFail.status).toBe(400);

      const rCrash = await app.fetch(
        new Request('http://localhost/std', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ crash: true })
        })
      );
      expect(rCrash.status).toBeGreaterThanOrEqual(400);
    });

    it('validates & projects per-status response schemas ({ 200, 404 }) and fails closed (500) on mismatch', async () => {
      const app = new BareJS();
      app.get(
        '/account/:id',
        {
          response: {
            200: Type.Object({ id: Type.String(), name: Type.String() }),
            404: Type.Object({ error: Type.String() })
          }
        },
        (ctx) => {
          if (ctx.params.id === 'missing') {
            return ctx.status(404).json({ error: 'Not found', internalTrace: 'SECRET_STACK' });
          }
          if (ctx.params.id === 'corrupt') {
            // Missing required `name` field -> fail-closed 500
            return { id: 'corrupt' } as any;
          }
          return { id: ctx.params.id, name: 'Bob', passwordHash: 'bcrypt$secret' };
        }
      );

      const r200 = await app.fetch(new Request('http://localhost/account/1'));
      expect(r200.status).toBe(200);
      expect(await r200.json()).toEqual({ id: '1', name: 'Bob' });

      const r404 = await app.fetch(new Request('http://localhost/account/missing'));
      expect(r404.status).toBe(404);
      expect(await r404.json()).toEqual({ error: 'Not found' });

      const rCorrupt = await app.fetch(new Request('http://localhost/account/corrupt'));
      expect(rCorrupt.status).toBe(500);
    });
  });

  describe('3. Single-Pass JIT & Recursive Response Projector (src/security/response-projector.ts)', () => {
    it('isStatusResponseMap distinguishes status maps from TypeBox/Zod/JSON schemas', () => {
      expect(isStatusResponseMap({ 200: Type.Object({ ok: Type.Boolean() }), 404: Type.Object({ err: Type.String() }) })).toBe(true);
      expect(isStatusResponseMap(Type.Object({ ok: Type.Boolean() }))).toBe(false);
      expect(isStatusResponseMap(z.object({ ok: z.boolean() }))).toBe(false);
      expect(isStatusResponseMap({})).toBe(false);
      expect(isStatusResponseMap({ 200: {}, invalidKey: {} })).toBe(false);
      expect(isStatusResponseMap(null)).toBe(false);
    });

    it('projects objects, arrays of objects, nested arrays, allOf, anyOf, patternProperties, and additionalProperties', () => {
      const { compileProjector } = createProjectorEngine({
        compileSingleSchema: (s) => compileNativeCheck(s),
        unwrapSchema: (s) => s
      });

      // 1. JIT single-pass object + nested array of objects
      const jitProj = compileProjector({
        type: 'object',
        properties: {
          id: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { sku: { type: 'string' } }
            }
          },
          matrix: {
            type: 'array',
            items: {
              type: 'array',
              items: { type: 'object', properties: { v: { type: 'number' } } }
            }
          }
        }
      })!;
      expect(
        jitProj({
          id: 'ord-1',
          secret: 'DROP',
          items: [{ sku: 'A', cost: 99 }],
          matrix: [[{ v: 1, hidden: true }]]
        })
      ).toEqual({
        id: 'ord-1',
        items: [{ sku: 'A' }],
        matrix: [[{ v: 1 }]]
      });

      // 2. Top-level array of objects JIT projector
      const arrProj = compileProjector({
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'number' } } }
      })!;
      expect(arrProj([{ id: 1, secret: 'x' }, { id: 2, secret: 'y' }])).toEqual([{ id: 1 }, { id: 2 }]);

      // 3. Fallback recursive projector: allOf merging
      const allOfProj = compileProjector({
        allOf: [
          { type: 'object', properties: { a: { type: 'string' } } },
          { type: 'object', properties: { b: { type: 'number' } } }
        ]
      })!;
      expect(allOfProj({ a: 'hi', b: 2, secret: 'nope' })).toEqual({ a: 'hi', b: 2 });

      // 4. Fallback recursive projector: anyOf branch matching
      const anyOfProj = compileProjector({
        anyOf: [
          { type: 'object', required: ['kind', 'x'], properties: { kind: { const: 'a' }, x: { type: 'number' } } },
          { type: 'object', required: ['kind', 'y'], properties: { kind: { const: 'b' }, y: { type: 'string' } } }
        ]
      })!;
      expect(anyOfProj({ kind: 'b', y: 'ok', leaked: true })).toEqual({ kind: 'b', y: 'ok' });

      // 5. Fallback recursive projector: patternProperties + additionalProperties
      const patProj = compileProjector({
        type: 'object',
        properties: { id: { type: 'string' } },
        patternProperties: { '^meta_': { type: 'object', properties: { k: { type: 'string' } } } },
        additionalProperties: { type: 'object', properties: { safe: { type: 'boolean' } } }
      })!;
      expect(
        patProj({
          id: '1',
          meta_a: { k: 'v', drop: 1 },
          extra: { safe: true, secret: 'drop' }
        })
      ).toEqual({
        id: '1',
        meta_a: { k: 'v' },
        extra: { safe: true }
      });

      // 6. Top-level array of arrays fallback
      const nestedArrProj = compileProjector({
        type: 'array',
        items: { type: 'array', items: { type: 'object', properties: { n: { type: 'number' } } } }
      })!;
      expect(nestedArrProj([[{ n: 5, hidden: 1 }]])).toEqual([[{ n: 5 }]]);
    });
  });

  describe('4. Rich Type Transformer (src/client/transformer.ts)', () => {
    it('round-trips Date, Map, Set, BigInt, RegExp, URL and strips __proto__/constructor/prototype', () => {
      const input = {
        createdAt: new Date('2026-12-09T00:00:00.000Z'),
        big: BigInt('900719925474099312345'),
        map: new Map<any, any>([['k1', 1], ['k2', new Set([10, 20])]]),
        set: new Set(['x', 'y']),
        regex: /bare-\d+/gi,
        url: new URL('https://barejs.dev/docs?a=1')
      };

      const wire = JSON.stringify(bareTransformer.serialize(input));
      const parsed = JSON.parse(wire);
      const out = bareTransformer.deserialize(parsed);

      expect(out.createdAt).toBeInstanceOf(Date);
      expect(out.createdAt.toISOString()).toBe('2026-12-09T00:00:00.000Z');
      expect(out.big).toBe(BigInt('900719925474099312345'));
      expect(out.map).toBeInstanceOf(Map);
      expect(out.map.get('k1')).toBe(1);
      expect(Array.from(out.map.get('k2'))).toEqual([10, 20]);
      expect(out.set).toBeInstanceOf(Set);
      expect(Array.from(out.set)).toEqual(['x', 'y']);
      expect(out.regex).toBeInstanceOf(RegExp);
      expect(out.regex.source).toBe('bare-\\d+');
      expect(out.regex.flags).toBe('gi');
      expect(out.url).toBeInstanceOf(URL);
      expect(out.url.href).toBe('https://barejs.dev/docs?a=1');

      // Prototype pollution keys stripped on deserialize
      const malicious = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"safe":"ok"}');
      const cleaned = bareTransformer.deserialize(malicious);
      expect(cleaned).toEqual({ safe: 'ok' });
      expect(({} as any).polluted).toBeUndefined();
    });
  });
});
