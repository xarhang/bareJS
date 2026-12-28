import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import { Context } from '../src/core/context';
import {
  buildHeaderObject,
  coerceFields,
  compileSingleSchema,
  createResponseFilter,
  isStandardSchema,
  isStatusResponseMap,
  native,
  schemaValidator,
  standard,
  typebox,
  unwrapSchema,
  validate,
  zod,
  type StandardSchemaV1
} from '../src/security/validators';

const makeCtx = (url: string, init: RequestInit = {}, params: Record<string, string> = {}): Context => {
  const ctx = new Context(false, params);
  ctx.req = new Request(url, init);
  return ctx;
};

const makeStd = (
  validateFn: (val: unknown) => any,
  vendor = 'custom'
): StandardSchemaV1 => ({
  '~standard': {
    version: 1,
    vendor,
    validate: validateFn
  }
});

const makeDeepObj = (depth: number): any => {
  let cur: any = { leaf: 1 };
  for (let i = 0; i < depth; i++) {
    cur = { next: cur };
  }
  return cur;
};

const jsonReq = (body: string, extraHeaders: Record<string, string> = {}) =>
  new Request('http://x/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...extraHeaders },
    body
  });

const makeCtxWithCustomJson = (fn: () => any, headers: Record<string, string> = {}, inPipeline = false): Context => {
  const ctx = makeCtx('http://x/api', { method: 'POST', headers });
  (ctx as any).jsonBodySyncOrAsync = fn;
  ctx._inPipeline = inPipeline;
  return ctx;
};

describe('Mutation coverage: validators.ts standalone engines & helpers', () => {
  it('exercises typebox(), native(), zod(), and standard() with Context, raw Request, 413, malformed JSON, errors, and omitted next', async () => {
    const tbSchema = Type.Object({ name: Type.String(), age: Type.Number() });
    const tbMw = typebox(tbSchema);
    expect((tbMw as any).__schema).toBe(tbSchema);

    // Context success + next omitted
    const cTb = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"a","age":1}' });
    expect(await tbMw(cTb, undefined as any)).toBeUndefined();
    expect(cTb.body).toEqual({ name: 'a', age: 1 });

    // Raw Request success + next called
    let called = false;
    await tbMw(jsonReq('{"name":"b","age":2}') as any, () => { called = true; return new Response('ok'); });
    expect(called).toBe(true);

    // 413 + malformed JSON + validation error
    const cTb413 = makeCtxWithCustomJson(() => Promise.reject(Object.assign(new Error('big'), { status: 413 })));
    const rTb413 = await tbMw(cTb413, () => new Response('ok'));
    expect(rTb413.status).toBe(413);
    expect((await rTb413.json()).code).toBe('PAYLOAD_TOO_LARGE');

    const rTbBad = await tbMw(makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad' }), () => new Response('ok'));
    expect(rTbBad.status).toBe(400);
    expect((await rTbBad.json()).message).toBe('Malformed JSON payload');

    const rTbFail = await tbMw(jsonReq('{"name":123}') as any, () => new Response('ok'));
    expect(rTbFail.status).toBe(400);
    const jTbFail = await rTbFail.json();
    expect(jTbFail.code).toBe('VALIDATION_FAILED');
    expect(jTbFail.path).toBeTruthy();

    // native()
    const natSchema = { type: 'object', required: ['x'], properties: { x: { type: 'number' } } };
    const natMw = native(natSchema);
    expect((natMw as any).__schema).toBe(natSchema);

    const cNat = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":7}' });
    expect(await natMw(cNat, undefined as any)).toBeUndefined();
    expect(cNat.body).toEqual({ x: 7 });

    const rNatRaw = await natMw(jsonReq('{"x":8}') as any, () => new Response('raw-ok'));
    expect(await rNatRaw.text()).toBe('raw-ok');

    const rNat413 = await natMw(makeCtxWithCustomJson(() => Promise.reject(Object.assign(new Error('big'), { status: 413 }))), () => new Response('ok'));
    expect(rNat413.status).toBe(413);

    const rNatBad = await natMw(jsonReq('{bad') as any, () => new Response('ok'));
    expect(rNatBad.status).toBe(400);
    expect((await rNatBad.json()).message).toBe('Invalid JSON payload');

    const rNatFail = await natMw(jsonReq('{"x":"nope"}') as any, () => new Response('ok'));
    expect(rNatFail.status).toBe(400);
    const jNatFail = await rNatFail.json();
    expect(jNatFail.field).toBeTruthy();

    // zod()
    const zSchema = z.object({ a: z.number() });
    const zMw = zod(zSchema);
    expect((zMw as any).__schema).toBe(zSchema);

    const cZ = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":3}' });
    expect(await zMw(cZ, undefined as any)).toBeUndefined();
    expect(cZ.body).toEqual({ a: 3 });

    const rZRaw = await zMw(jsonReq('{"a":4}') as any, () => new Response('z-ok'));
    expect(await rZRaw.text()).toBe('z-ok');

    const rZ413 = await zMw(makeCtxWithCustomJson(() => Promise.reject(Object.assign(new Error('big'), { status: 413 }))), () => new Response('ok'));
    expect(rZ413.status).toBe(413);

    const rZBad = await zMw(jsonReq('{bad') as any, () => new Response('ok'));
    expect(rZBad.status).toBe(400);

    const rZFail = await zMw(jsonReq('{"a":"bad"}') as any, () => new Response('ok'));
    expect(rZFail.status).toBe(400);
    expect((await rZFail.json()).code).toBe('ZOD_ERROR');

    const zThrow = z.any().superRefine(() => { throw new Error('boom'); });
    const rZThrow = await zod(zThrow)(jsonReq('{}') as any, () => new Response('ok'));
    expect(rZThrow.status).toBe(400);
    expect((await rZThrow.json()).message).toBe('Validation failed');

    // standard()
    const sOk = makeStd(async (v) => ({ value: { wrapped: v } }));
    const sMw = standard(sOk);
    expect((sMw as any).__schema).toBe(sOk);

    const cS = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"k":1}' });
    expect(await sMw(cS, undefined as any)).toBeUndefined();
    expect(cS.body).toEqual({ wrapped: { k: 1 } });

    const rSRaw = await sMw(jsonReq('{"k":2}') as any, () => new Response('s-ok'));
    expect(await rSRaw.text()).toBe('s-ok');

    const rS413 = await sMw(makeCtxWithCustomJson(() => Promise.reject(Object.assign(new Error('big'), { status: 413 }))), () => new Response('ok'));
    expect(rS413.status).toBe(413);

    const rSBad = await sMw(jsonReq('{bad') as any, () => new Response('ok'));
    expect(rSBad.status).toBe(400);

    const rSThrow = await standard(makeStd(() => { throw new Error('std boom'); }))(jsonReq('{}') as any, () => new Response('ok'));
    expect(rSThrow.status).toBe(400);
    expect((await rSThrow.json()).message).toBe('Validation failed');

    // Invalid result shapes in formatStandardResult: null, primitive, missing value/issues
    for (const badRes of [null, 'oops', {}]) {
      const r = await standard(makeStd(() => badRes))(jsonReq('{}') as any, () => new Response('ok'));
      expect(r.status).toBe(400);
      expect((await r.json()).errors.message).toBe('Invalid validator result');
    }

    // Issues formatting: { key } object, primitive path, null item in path, omitted path, empty message
    const rIssues = await standard(makeStd(() => ({
      issues: [
        { message: '', path: [{ key: 'user' }, 'name', 0, null] },
        { message: 'bad root' }
      ]
    })))(jsonReq('{}') as any, () => new Response('ok'));
    expect(rIssues.status).toBe(400);
    expect((await rIssues.json()).errors).toEqual([
      { message: 'Validation failed', path: ['user', 'name', 0, null] },
      { message: 'bad root' }
    ]);
  });

  it('exercises isStandardSchema(), unwrapSchema(), and validate() smart dispatch', async () => {
    // isStandardSchema
    expect(isStandardSchema(null)).toBe(false);
    expect(isStandardSchema('str')).toBe(false);
    expect(isStandardSchema({})).toBe(false);
    expect(isStandardSchema({ '~standard': null })).toBe(false);
    expect(isStandardSchema({ '~standard': { validate: 'nope' } })).toBe(false);
    expect(isStandardSchema(makeStd((v) => ({ value: v })))).toBe(true);
    const fnStd = Object.assign((v: any) => v, { '~standard': { version: 1 as const, vendor: 'ark', validate: (v: any) => ({ value: v }) } });
    expect(isStandardSchema(fnStd)).toBe(true);

    // unwrapSchema
    const obj = { type: 'string' };
    expect(unwrapSchema(obj)).toBe(obj);
    const wrapped = Object.assign(() => {}, { __schema: obj });
    expect(unwrapSchema(wrapped)).toBe(obj);
    const unwrappedFnStd = unwrapSchema(fnStd);
    expect(typeof unwrappedFnStd).toBe('object');
    expect(unwrappedFnStd['~standard']).toBe(fnStd['~standard']);
    const plainFn = () => {};
    expect(unwrapSchema(plainFn)).toBe(plainFn);

    // validate() dispatch paths
    expect(typeof validate(null)).toBe('function');
    expect(typeof validate('bad' as any)).toBe('function');

    const vZod = validate(z.object({ n: z.number() }));
    expect((await vZod(jsonReq('{"n":"bad"}') as any, () => new Response('ok'))).status).toBe(400);

    const vStd = validate(fnStd);
    expect((await vStd(jsonReq('{"ok":1}') as any, () => new Response('std-ok'))).status).toBe(200);

    const kindSchema = Object.assign(Type.Object({ a: Type.Number() }), { kind: 'Object' });
    const vKind = validate(kindSchema);
    expect((await vKind(jsonReq('{"a":"no"}') as any, () => new Response('ok'))).status).toBe(400);

    const vTbSym = validate(Type.Object({ a: Type.Number() }));
    expect((await vTbSym(jsonReq('{"a":"no"}') as any, () => new Response('ok'))).status).toBe(400);

    const vPlainJson = validate({ type: 'object', properties: { a: { type: 'number' } }, required: ['a'] });
    expect((await vPlainJson(jsonReq('{"a":1}') as any, () => new Response('ok'))).status).toBe(200);

    // TypeBox-uncompilable { type } falls back to native()
    const vFallback = validate({ type: 'object', properties: { a: { type: 'string', pattern: '(a+)+$' } } });
    expect((await vFallback(jsonReq('{"a":"aa"}') as any, () => new Response('ok'))).status).toBe(200);

    // Plain object without kind/type -> native()
    const vNoType = validate({ properties: { a: { type: 'number' } } });
    expect((await vNoType(jsonReq('{"a":1}') as any, () => new Response('ok'))).status).toBe(200);

    // Wrapped middleware passed to validate()
    const vWrapped = validate(wrapped);
    expect((await vWrapped(jsonReq('"hi"') as any, () => new Response('ok'))).status).toBe(200);
  });

  it('exercises compileSingleSchema() across invalid, Zod sync/async/throw, Standard sync/async/throw, TypeBox optional/recursive/ref/fallback', async () => {
    // Invalid schemas
    expect(compileSingleSchema(null)('x')).toEqual({ ok: false, error: { message: 'Invalid schema definition' } });
    expect(compileSingleSchema(42)('x')).toEqual({ ok: false, error: { message: 'Invalid schema definition' } });

    // Zod sync ok/fail
    const zCheck = compileSingleSchema(z.object({ n: z.number() }));
    expect(zCheck({ n: 1 })).toEqual({ ok: true, data: { n: 1 } });
    expect((zCheck({ n: 'x' }) as any).ok).toBe(false);

    // Zod sync throws -> safeParseAsync ok/fail/reject
    const zAsyncOk = compileSingleSchema(z.string().refine(async (s) => s.length > 0, 'empty'));
    expect(await zAsyncOk('hi')).toEqual({ ok: true, data: 'hi' });
    expect((await zAsyncOk('')).ok).toBe(false);

    const zAsyncReject = compileSingleSchema({
      _def: {},
      safeParse: () => { throw new Error('sync'); },
      safeParseAsync: () => Promise.reject(new Error('async boom'))
    });
    expect(await zAsyncReject('x')).toEqual({ ok: false, error: { message: 'Validation failed' } });

    const zNoAsync = compileSingleSchema({
      _def: {},
      safeParse: () => { throw new Error('sync'); }
    });
    expect(zNoAsync('x')).toEqual({ ok: false, error: { message: 'Validation failed' } });

    // Standard Schema sync/async/throw/reject
    expect(compileSingleSchema(makeStd((v) => ({ value: v })))('ok')).toEqual({ ok: true, data: 'ok' });
    expect(compileSingleSchema(makeStd(() => { throw new Error('boom'); }))('x')).toEqual({ ok: false, error: { message: 'Validation failed' } });
    expect(await compileSingleSchema(makeStd(async (v) => ({ value: v })))('ok')).toEqual({ ok: true, data: 'ok' });
    expect(await compileSingleSchema(makeStd(() => Promise.reject(new Error('rej'))))('x')).toEqual({ ok: false, error: { message: 'Validation failed' } });

    // Top-level Type.Optional with TypeBox compiler AND with native fallback
    const optTb = compileSingleSchema(Type.Optional(Type.String()));
    expect(optTb(undefined)).toEqual({ ok: true, data: undefined });
    expect(optTb('hi')).toEqual({ ok: true, data: 'hi' });
    expect((optTb(123) as any).ok).toBe(false);

    const optNative = compileSingleSchema({
      [Symbol.for('TypeBox.Optional')]: 'Optional',
      type: 'string',
      pattern: '(a+)+$'
    });
    expect(optNative(undefined)).toEqual({ ok: true, data: undefined });
    expect((optNative(123) as any).ok).toBe(false);

    // Recursive TypeBox schema with $id and $defs
    const NodeSchema = Type.Recursive((Self) =>
      Type.Object({
        value: Type.Number(),
        next: Type.Optional(Self)
      }, { $id: 'MutNode' })
    );
    const rootWithDefs = {
      $id: 'MutRoot',
      $defs: { Node: NodeSchema },
      type: 'object',
      properties: { head: { $ref: '#/$defs/Node' } },
      required: ['head']
    };
    const subCheck = compileSingleSchema({ $ref: '#/$defs/Node' }, rootWithDefs);
    expect((subCheck({ value: 1, next: { value: 2 } }) as any).ok).toBe(true);
    expect((subCheck({ value: 'bad' }) as any).ok).toBe(false);

    // root && isNativeRefSchema(root) path
    const nativeRefRoot = {
      $defs: {
        Item: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] }
      },
      $ref: '#/$defs/Item'
    };
    const refCheck = compileSingleSchema(nativeRefRoot, nativeRefRoot);
    expect((refCheck({ id: 5 }) as any).ok).toBe(true);
    expect((refCheck({ id: 'no' }) as any).ok).toBe(false);
    expect((compileSingleSchema(rootWithDefs.properties.head, rootWithDefs)({ value: 1 }) as any).ok).toBe(true);

    // TypeBox compiler error message & native fallback error path
    const weirdCheck = compileSingleSchema({ type: 'object', properties: { x: { type: 'number' } }, required: ['x'] });
    expect((weirdCheck({ x: 'nope' }) as any).error.path).toBe('x');
    const tbErrCheck = compileSingleSchema(Type.Object({ x: Type.Number() }));
    expect((tbErrCheck({ x: 'nope' }) as any).error.path).toBe('/x');
  });

  it('exercises createResponseFilter(), status maps, NODE_ENV=production, RangeError, and async filters', async () => {
    expect(isStatusResponseMap({ 99: Type.String() })).toBe(false);
    expect(isStatusResponseMap({ 600: Type.String() })).toBe(false);
    expect(isStatusResponseMap({ '200.5': Type.String() })).toBe(false);
    const map = { 100: Type.Object({ ok: Type.Boolean() }), 599: Type.Object({ err: Type.String() }) };
    expect(isStatusResponseMap(map)).toBe(true);
    const mapFilter = createResponseFilter(map);

    expect(mapFilter({ ok: true, secret: 'x' }, 100)).toEqual({ ok: true });
    expect(mapFilter({ err: 'boom', extra: 1 }, 599)).toEqual({ err: 'boom' });
    // Unmapped status passes through untouched (including 99, 600, 200.5)
    expect(mapFilter({ raw: 1 }, 201)).toEqual({ raw: 1 });
    expect(mapFilter({ raw: 1 }, 99)).toEqual({ raw: 1 });
    expect(mapFilter({ raw: 1 }, 600)).toEqual({ raw: 1 });
    // status omitted: falls back to Response.status or 200
    const resp100 = new Response('hi', { status: 200 });
    expect(mapFilter(resp100)).toBe(resp100);
    const respFilter = createResponseFilter({ 200: Type.Object({ a: Type.Number() }) });
    expect(respFilter({ a: 1, secret: 2 })).toEqual({ a: 1 });
    const rawResp = new Response('pass');
    expect(respFilter(rawResp)).toBe(rawResp);

    // Async response filter
    const asyncRespFilter = createResponseFilter(makeStd(async (v) => ({ value: { async: v } })));
    expect(await asyncRespFilter({ x: 1 })).toEqual({ async: { x: 1 } });

    // Non-production vs production 500 error shape
    const origEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'test';
      const devRes: Response = respFilter({ a: 'wrong' });
      expect(devRes.status).toBe(500);
      const devJson = await devRes.json();
      expect(devJson.code).toBe('RESPONSE_VALIDATION_FAILED');
      expect(devJson.error).toBeDefined();

      process.env.NODE_ENV = 'production';
      const prodRes: Response = respFilter({ a: 'wrong' });
      expect(prodRes.status).toBe(500);
      const prodJson = await prodRes.json();
      expect(prodJson).toEqual({ status: 'error', code: 'RESPONSE_VALIDATION_FAILED', message: 'Internal Server Error' });
    } finally {
      process.env.NODE_ENV = origEnv;
    }

    // Response projector RangeError -> 500 RESPONSE_VALIDATION_FAILED (and non-RangeError rethrown)
    const recSchema = { $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } }, $ref: '#/$defs/N' };
    const deepResFilter = createResponseFilter(recSchema);
    const deepOut: Response = deepResFilter(makeDeepObj(270));
    expect(deepOut.status).toBe(500);
    expect((await deepOut.json()).code).toBe('RESPONSE_VALIDATION_FAILED');

    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'a', { enumerable: true, get() { throw new TypeError('getter fail'); } });
    expect(() => respFilter(throwingGetter)).toThrow(TypeError);
  });

  it('exercises buildHeaderObject() and coerceFields() exact boundaries', () => {
    // buildHeaderObject: undefined, Headers, plain object, forbidden keys, mixed-case remapping
    expect(buildHeaderObject(undefined)).toEqual({});
    const hdrs = new Headers({ 'X-Api-Key': 'secret', 'X-Keep': '1' });
    const mapped = buildHeaderObject(hdrs, Type.Object({ 'X-Api-Key': Type.String(), 'x-keep': Type.String(), 'X-Keep': Type.String() }));
    expect(mapped['X-Api-Key']).toBe('secret');
    expect('x-api-key' in mapped).toBe(false);
    expect(mapped['X-Keep']).toBe('1');
    expect(mapped['x-keep']).toBe('1');

    const plainMapped = buildHeaderObject(
      { 'X-Foo': '123', __proto__: 'bad', constructor: 'bad', prototype: 'bad' } as any,
      { type: 'object', properties: { 'X-Foo': { type: 'string' }, __proto__: { type: 'string' }, constructor: { type: 'string' }, prototype: { type: 'string' } } }
    );
    expect(plainMapped['X-Foo']).toBe('123');
    expect(Object.hasOwn(plainMapped, '__proto__')).toBe(false);
    expect(Object.hasOwn(plainMapped, 'constructor')).toBe(false);
    expect(Object.hasOwn(plainMapped, 'prototype')).toBe(false);

    // coerceFields: no props returns same ref
    const orig = { a: '1' };
    expect(coerceFields(orig, null)).toBe(orig);

    const schema = {
      type: 'object',
      properties: {
        num128: { type: 'number' },
        num129: { type: 'number' },
        inf: { type: 'number' },
        intUnion: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        oneOfBool: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        typeArr: { type: ['number', 42] },
        alreadyNum: { type: 'number' },
        flagT: { type: 'boolean' },
        flagF: { type: 'boolean' },
        flagOther: { type: 'boolean' },
        missing: { type: 'number' }
      }
    };
    const s128 = '1'.repeat(128);
    const s129 = '1'.repeat(129);
    const coerced = coerceFields({
      num128: s128,
      num129: s129,
      inf: '1e999',
      intUnion: '42',
      oneOfBool: 'true',
      typeArr: '3.5',
      alreadyNum: 9,
      flagT: 'true',
      flagF: 'false',
      flagOther: 'yes'
    }, schema);
    expect(typeof coerced.num128).toBe('number');
    expect(coerced.num129).toBe(s129);
    expect(coerced.inf).toBe('1e999');
    expect(coerced.intUnion).toBe(42);
    expect(coerced.oneOfBool).toBe(true);
    expect(coerced.typeArr).toBe(3.5);
    expect(coerced.alreadyNum).toBe(9);
    expect(coerced.flagT).toBe(true);
    expect(coerced.flagF).toBe(false);
    expect(coerced.flagOther).toBe('yes');
    expect('missing' in coerced).toBe(false);

    // ZodUnion + ZodBoolean + ZodNumber
    const zCoerced = coerceFields({ u: '12', b: 'false' }, z.object({
      u: z.union([z.string(), z.number()]),
      b: z.boolean()
    }));
    expect(zCoerced.u).toBe(12);
    expect(zCoerced.b).toBe(false);
  });

  it('exercises schemaValidator() across sync/async parts, query arrays, stripUnknown, TypeBox fast path, and general body path', async () => {
    // 1. !bodyCheck with responseFilter in pipeline + async validateSyncParts + omitted next
    const noBodyMw = schemaValidator({
      params: makeStd(async (v: any) => (v.id === 'bad' ? { issues: [{ message: 'bad param' }] } : { value: { ...v, extra: 1 } })),
      query: makeStd(async (v: any) => (v.q === 'bad' ? { issues: [{ message: 'bad query' }] } : { value: { ...v, qextra: 1 } })),
      headers: makeStd(async (v: any) => (v['x-bad'] ? { issues: [{ message: 'bad hdr' }] } : { value: v })),
      cookies: makeStd(async (v: any) => (v.c === 'bad' ? { issues: [{ message: 'bad cookie' }] } : { value: { ...v, cextra: 1 } })),
      response: Type.Object({ ok: Type.Boolean() })
    });
    expect((noBodyMw as any).__responseOnly).toBe(false);
    expect((noBodyMw as any).__responseFilter).toBeDefined();

    const cBadParam = makeCtx('http://x/api', {}, { id: 'bad' });
    cBadParam._inPipeline = true;
    expect((await (noBodyMw(cBadParam, () => new Response('ok')) as Promise<Response>)).status).toBe(400);
    expect((await noBodyMw(makeCtx('http://x/api?q=bad', {}, { id: 'ok' }), () => new Response('ok'))).status).toBe(400);
    expect((await noBodyMw(makeCtx('http://x/api', { headers: { 'x-bad': '1' } }, { id: 'ok' }), () => new Response('ok'))).status).toBe(400);
    expect((await noBodyMw(makeCtx('http://x/api', { headers: { cookie: 'c=bad' } }, { id: 'ok' }), () => new Response('ok'))).status).toBe(400);

    const cAllOk = makeCtx('http://x/api?q=ok', { headers: { cookie: 'c=ok' } }, { id: 'ok' });
    cAllOk._inPipeline = true;
    expect(await noBodyMw(cAllOk, undefined as any)).toBeUndefined();
    expect(cAllOk._schemaFilter).toBeDefined();

    // Sync validateSyncParts error codes + query arrays (numeric & string) + stripUnknown
    const syncPartsMw = schemaValidator({
      params: Type.Object({ id: Type.Number() }),
      query: Type.Object({
        tags: Type.Optional(Type.Array(Type.String())),
        nums: Type.Optional(Type.Array(Type.Number()))
      }),
      headers: Type.Object({ 'x-tok': Type.String() }),
      cookies: Type.Object({ sid: Type.String() }),
      stripUnknown: true
    });
    expect(await (syncPartsMw(makeCtx('http://x/api', {}, { id: 'nope' }), () => new Response('ok')) as Response).json()).toMatchObject({ code: 'PARAMS_INVALID' });
    expect(await (syncPartsMw(makeCtx('http://x/api?nums=bad', {}, { id: '5' }), () => new Response('ok')) as Response).json()).toMatchObject({ code: 'QUERY_INVALID' });
    expect(await (syncPartsMw(makeCtx('http://x/api?tags=a&tags=b&nums=1&nums=2', {}, { id: '5' }), () => new Response('ok')) as Response).json()).toMatchObject({ code: 'HEADERS_INVALID' });
    expect(await (syncPartsMw(makeCtx('http://x/api', { headers: { 'x-tok': 't' } }, { id: '5' }), () => new Response('ok')) as Response).json()).toMatchObject({ code: 'COOKIES_INVALID' });

    const cSyncOk = makeCtx('http://x/api?tags=a&tags=b&nums=1&nums=2&extra=x', { headers: { 'x-tok': 't', cookie: 'sid=s1; other=drop' } }, { id: '5' });
    expect(await syncPartsMw(cSyncOk, undefined as any)).toBeUndefined();
    expect(cSyncOk.params).toEqual({ id: 5 });
    expect(cSyncOk._query).toEqual({ tags: ['a', 'b'], nums: [1, 2] });
    expect(cSyncOk._cookies).toEqual({ sid: 's1' });

    // ZodArray numeric query array including 1e999 staying string
    const zQueryMw = schemaValidator({
      query: z.object({ nums: z.array(z.number()).optional() })
    });
    const cZq = makeCtx('http://x/api?nums=1&nums=1e999');
    expect((zQueryMw(cZq, () => new Response('ok')) as Response).status).toBe(400);

    // responseOnly true when no sync parts and no body
    const respOnlyMw = schemaValidator({ response: Type.Object({ a: Type.Number() }) });
    expect((respOnlyMw as any).__responseOnly).toBe(true);
    expect(respOnlyMw(makeCtx('http://x/api'), undefined as any)).toBeUndefined();

    // 2. TypeBox body-only fast path
    const tbOptMw = schemaValidator({
      body: Type.Optional(Type.Object({ x: Type.Number() })),
      response: Type.Object({ x: Type.Number() })
    });
    expect((tbOptMw as any).__bodyOnly).toBe(true);
    expect((tbOptMw as any).__bodySteps).toBeDefined();

    // body === null header checks: no ct, cl='0', no te -> undefined (passes optional)
    const cNullPass = makeCtxWithCustomJson(() => null, { 'content-length': '0' }, true);
    expect(tbOptMw(cNullPass, undefined as any)).toBeUndefined();
    expect(cNullPass.body).toBeUndefined();
    expect(cNullPass._schemaFilter).toBeDefined();

    // body === null with cl='5' -> stays null (fails Type.Optional(Object))
    expect((tbOptMw(makeCtxWithCustomJson(() => null, { 'content-length': '5' }), () => new Response('ok')) as Response).status).toBe(400);
    // body === null with content-type -> stays null
    expect((tbOptMw(makeCtxWithCustomJson(() => null, { 'content-type': 'application/json' }), () => new Response('ok')) as Response).status).toBe(400);
    // body === null with transfer-encoding -> stays null
    expect((tbOptMw(makeCtxWithCustomJson(() => null, { 'transfer-encoding': 'chunked' }), () => new Response('ok')) as Response).status).toBe(400);

    // Synchronous 413 and malformed JSON throws
    const rFast413 = tbOptMw(makeCtxWithCustomJson(() => { throw Object.assign(new Error('big'), { status: 413 }); }), () => new Response('ok')) as Response;
    expect(rFast413.status).toBe(413);
    const rFast400 = tbOptMw(makeCtxWithCustomJson(() => { throw new Error('syntax'); }), () => new Response('ok')) as Response;
    expect(rFast400.status).toBe(400);

    // Async jsonBodySyncOrAsync on fast path
    expect(await (tbOptMw(makeCtxWithCustomJson(() => Promise.resolve({ x: 9 })), () => new Response('ok')) as Promise<Response>)).toBeInstanceOf(Response);

    // 3. General body path: stripUnknown + RangeError -> throws Error(status: 400), non-RangeError rethrown unchanged
    const recInputSchema = { $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } }, $ref: '#/$defs/N' };
    const stripDeepMw = schemaValidator({ body: recInputSchema, stripUnknown: true });
    let deepErr: any;
    try {
      await stripDeepMw(makeCtxWithCustomJson(() => makeDeepObj(270)), () => new Response('ok'));
    } catch (e) {
      deepErr = e;
    }
    expect(deepErr).toBeInstanceOf(Error);
    expect(deepErr.status).toBe(400);
    expect(deepErr.message).toBe('Value is nested too deeply');

    const stripObjMw = schemaValidator({ body: Type.Object({ keep: Type.Number() }), stripUnknown: true });
    const cStrip = makeCtxWithCustomJson(() => ({ keep: 1, drop: 2 }));
    expect(stripObjMw(cStrip, undefined as any)).toBeUndefined();
    expect(cStrip.body).toEqual({ keep: 1 });

    const badGetterBody: any = {};
    Object.defineProperty(badGetterBody, 'keep', { enumerable: true, get() { return 1; } });
    let rethrown: any;
    const stripThrowMw = schemaValidator({ body: Type.Object({ keep: Type.Number() }), stripUnknown: true });
    const getterErrObj = new Proxy({ keep: 1 }, {
      get(_t, prop) {
        if (prop === 'keep') {
          if (getterHits++ > 0) throw new TypeError('projector boom');
          return 1;
        }
        return undefined;
      }
    });
    let getterHits = 0;
    try {
      await stripThrowMw(makeCtxWithCustomJson(() => getterErrObj), () => new Response('ok'));
    } catch (e) {
      rethrown = e;
    }
    expect(rethrown).toBeInstanceOf(TypeError);
    expect(rethrown.status).toBeUndefined();
    void badGetterBody;

    // General body path with Zod throwing -> safeParseAsync ok/fail, plus non-Zod throwing
    const zBodyAsyncMw = schemaValidator({
      body: z.object({ a: z.string() }).refine(async (v) => v.a === 'ok', 'nope'),
      response: Type.Object({ ok: Type.Boolean() })
    });
    const cZOk = makeCtxWithCustomJson(() => ({ a: 'ok' }), {}, true);
    await zBodyAsyncMw(cZOk, () => new Response('ok'));
    expect(cZOk.body).toEqual({ a: 'ok' });
    expect((await zBodyAsyncMw(makeCtxWithCustomJson(() => ({ a: 'no' })), () => new Response('ok'))).status).toBe(400);

    // General body path with body === null header checks
    const zOptMw = schemaValidator({ body: z.object({ a: z.string() }).optional() });
    expect(zOptMw(makeCtxWithCustomJson(() => null, {}), undefined as any)).toBeUndefined();
    expect((zOptMw(makeCtxWithCustomJson(() => null, { 'content-length': '5' }), () => new Response('ok')) as Response).status).toBe(400);
    expect((zOptMw(makeCtxWithCustomJson(() => null, { 'content-type': 'application/json' }), () => new Response('ok')) as Response).status).toBe(400);
    expect((zOptMw(makeCtxWithCustomJson(() => null, { 'transfer-encoding': 'chunked' }), () => new Response('ok')) as Response).status).toBe(400);

    // General body path synchronous & async body parse errors + sync/async validateSyncParts before runBodyStep
    const comboMw = schemaValidator({
      query: makeStd(async (v: any) => (v.bad ? { issues: [{ message: 'q bad' }] } : { value: v })),
      body: makeStd(async (v: any) => ({ value: v }))
    });
    expect((comboMw as any).__bodyOnly).toBe(false);
    expect((await comboMw(makeCtx('http://x/api?bad=1', { method: 'POST' }), () => new Response('ok'))).status).toBe(400);
    const cComboOk = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"hi":1}' });
    await comboMw(cComboOk, undefined as any);
    expect(cComboOk.body).toEqual({ hi: 1 });

    const rGen413 = zOptMw(makeCtxWithCustomJson(() => { throw Object.assign(new Error('big'), { status: 413 }); }), () => new Response('ok')) as Response;
    expect(rGen413.status).toBe(413);
    const rGen400 = zOptMw(makeCtxWithCustomJson(() => { throw new Error('syntax'); }), () => new Response('ok')) as Response;
    expect(rGen400.status).toBe(400);

    // Async jsonBodySyncOrAsync on general body path
    const cGenAsync = makeCtxWithCustomJson(() => Promise.resolve({ a: 'ok' }));
    await zOptMw(cGenAsync, () => new Response('ok'));
    expect(cGenAsync.body).toEqual({ a: 'ok' });

    // Sync validateSyncParts error short-circuiting before runBodyStep
    const syncComboMw = schemaValidator({
      params: Type.Object({ id: Type.Number() }),
      body: z.object({ a: z.string() })
    });
    expect((syncComboMw(makeCtx('http://x/api', { method: 'POST' }, { id: 'nope' }), () => new Response('ok')) as Response).status).toBe(400);
  });

  it('kills remaining branch and guard mutants in validators.ts', async () => {
    // 1. zod() assigns transformed result.data onto ctx.body (native() returns original object unchanged)
    const zTransformMw = zod(z.object({ n: z.string().transform((s) => s.length) }));
    const cZTr = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"n":"abc"}' });
    await zTransformMw(cZTr, () => new Response('ok'));
    expect(cZTr.body).toEqual({ n: 3 });

    // 2. validate() exact error code & transformation dispatch checks
    const rVZod = await validate(z.object({ n: z.number() }))(jsonReq('{"n":"bad"}') as any, () => new Response('ok'));
    expect((await rVZod.json()).code).toBe('ZOD_ERROR');

    const cVStd = makeCtx('http://x/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"v":1}' });
    await validate(makeStd((v: any) => ({ value: { transformed: v.v } })))(cVStd, () => new Response('ok'));
    expect(cVStd.body).toEqual({ transformed: 1 });

    const rVPlain = await validate({ type: 'object', properties: { a: { type: 'number' } }, required: ['a'] })(jsonReq('{"a":"no"}') as any, () => new Response('ok'));
    expect((await rVPlain.json()).code).toBe('TYPE_MISMATCH');

    // TypeBox symbol-only schema (no `.kind`) dispatches to typebox()
    const symOnlyTb = Type.Object({ a: Type.Number() });
    expect((symOnlyTb as any).kind).toBeUndefined();
    const rVSym = await validate(symOnlyTb)(jsonReq('{"a":"no"}') as any, () => new Response('ok'));
    expect((await rVSym.json()).code).toBe('VALIDATION_FAILED');

    // 3. compileSingleSchema(): truthy non-ref root still compiles via TypeBox (path '/x' vs native 'x')
    const tbRoot = Type.Object({ x: Type.Number() });
    expect((compileSingleSchema(tbRoot, tbRoot)({ x: 'no' }) as any).error.path).toBe('/x');
    const recNode = Type.Object({ v: Type.Number() }, { $id: 'RecCheckNode' });
    const recCheck = compileSingleSchema(Type.Object({ n: Type.Ref('RecCheckNode') }), recNode);
    expect((recCheck({ n: { v: 1 } }) as any).ok).toBe(true);
    expect((recCheck({ n: { v: 'bad' } }) as any).ok).toBe(false);

    // 4. collectPrimitiveTypes() skips null/primitive entries in anyOf
    const coercedAny = coerceFields({ x: '12' }, { type: 'object', properties: { x: { anyOf: [null, 'bad', { type: 'number' }] } } });
    expect(coercedAny.x).toBe(12);

    // 5. buildHeaderObject(): forbidden schema keys and missing mixed-case schema key
    const schemaProps: Record<string, any> = { 'X-Missing': { type: 'string' }, constructor: { type: 'string' }, prototype: { type: 'string' } };
    Object.defineProperty(schemaProps, '__proto__', { enumerable: true, value: { type: 'string' } });
    const built = buildHeaderObject(new Headers({ constructor: 'evil', prototype: 'evil' }), { type: 'object', properties: schemaProps });
    expect(Object.hasOwn(built, 'X-Missing')).toBe(false);
    expect(Object.hasOwn(built, 'constructor')).toBe(false);
    expect(Object.hasOwn(built, 'prototype')).toBe(false);
    expect(Object.hasOwn(built, '__proto__')).toBe(false);

    // 6. stripUnknown: false preserves extra keys on query, params, and cookies
    const keepExtrasMw = schemaValidator({
      params: Type.Object({ pid: Type.String() }),
      query: Type.Object({ keep: Type.String() }),
      cookies: Type.Object({ sid: Type.String() }),
      stripUnknown: false
    });
    const cKeep = makeCtx('http://x/api?keep=1&extra=2', { headers: { cookie: 'sid=1; cextra=2' } }, { pid: '1', pextra: '2' });
    await keepExtrasMw(cKeep, undefined as any);
    expect(cKeep.params).toEqual({ pid: '1', pextra: '2' });
    expect(cKeep._query).toEqual({ keep: '1', extra: '2' });
    expect(cKeep._cookies).toEqual({ sid: '1', cextra: '2' });

    // 7. queryArrayNumeric strictly distinguishes integer, number, and string arrays (and leaves non-numeric strings untouched)
    const qArrMw = schemaValidator({
      query: {
        type: 'object',
        properties: {
          ints: { type: 'array', items: { type: 'integer' } },
          nums: { type: 'array', items: { type: 'number' } },
          strs: { type: 'array', items: { type: 'string' } }
        }
      }
    });
    const cQArr = makeCtx('http://x/api?ints=1&ints=2&nums=1.5&nums=2.5&strs=1&strs=2');
    await qArrMw(cQArr, undefined as any);
    expect(cQArr._query).toEqual({ ints: [1, 2], nums: [1.5, 2.5], strs: ['1', '2'] });

    const qArrBad = makeCtx('http://x/api?ints=1&ints=abc');
    expect((qArrMw(qArrBad, () => new Response('ok')) as Response).status).toBe(400);

    // 8. responseFilter && ctx._inPipeline guards and __responseFilter metadata
    const noBodyRespMw = schemaValidator({ response: Type.Object({ a: Type.Number() }) });
    const cOutOfPipe = makeCtx('http://x/api');
    cOutOfPipe._inPipeline = false;
    noBodyRespMw(cOutOfPipe, undefined as any);
    expect(cOutOfPipe._schemaFilter).toBeUndefined();

    const fastWithResp = schemaValidator({ body: Type.Object({ a: Type.Number() }), response: Type.Object({ a: Type.Number() }) });
    const fastNoResp = schemaValidator({ body: Type.Object({ a: Type.Number() }) });
    expect((fastWithResp as any).__responseFilter).toBeDefined();
    expect((fastNoResp as any).__responseFilter).toBeUndefined();
    const cFastOut = makeCtxWithCustomJson(() => ({ a: 1 }), {}, false);
    fastWithResp(cFastOut, undefined as any);
    expect(cFastOut._schemaFilter).toBeUndefined();

    // Fast path async jsonBodySyncOrAsync actually awaits and assigns ctx.body
    const cFastAsync = makeCtxWithCustomJson(() => Promise.resolve({ a: 42 }), {}, false);
    await fastWithResp(cFastAsync, () => new Response('ok'));
    expect(cFastAsync.body).toEqual({ a: 42 });

    const genWithResp = schemaValidator({ body: z.object({ a: z.number() }), response: Type.Object({ a: Type.Number() }) });
    const genNoResp = schemaValidator({ body: z.object({ a: z.number() }) });
    expect((genWithResp as any).__responseFilter).toBeDefined();
    expect((genNoResp as any).__responseFilter).toBeUndefined();
    const cGenOut = makeCtxWithCustomJson(() => ({ a: 1 }), {}, false);
    genWithResp(cGenOut, undefined as any);
    expect(cGenOut._schemaFilter).toBeUndefined();
    const cGenNoResp = makeCtxWithCustomJson(() => ({ a: 1 }), {}, true);
    genNoResp(cGenNoResp, undefined as any);
    expect(cGenNoResp._schemaFilter).toBeUndefined();

    // 9. Exact error message & path assertions (kills || -> && fallback mutants on lines 64, 65, 99, 368, 728)
    const rTbMsg = await typebox(Type.Object({ name: Type.String() }))(jsonReq('{"name":123}') as any, () => new Response('ok'));
    const jTbMsg = await rTbMsg.json();
    expect(jTbMsg.message).not.toBe('Invalid input');
    expect(jTbMsg.message.length).toBeGreaterThan(0);
    expect(jTbMsg.path).toBe('/name');

    const rNatMsg = await native({ type: 'object', properties: { x: { type: 'number' } }, required: ['x'] })(jsonReq('{"x":"nope"}') as any, () => new Response('ok'));
    const jNatMsg = await rNatMsg.json();
    expect(jNatMsg.message).not.toBe('Validation failed');
    expect(jNatMsg.message.length).toBeGreaterThan(0);

    const tbSingleErr = compileSingleSchema(Type.Object({ x: Type.Number() }))({ x: 'nope' }) as any;
    expect(tbSingleErr.error.message).not.toBe('Invalid input');
    expect(tbSingleErr.error.message.length).toBeGreaterThan(0);

    const rFastMsg = fastNoResp(makeCtxWithCustomJson(() => ({ a: 'bad' })), () => new Response('ok')) as Response;
    const jFastMsg = await rFastMsg.json();
    expect(jFastMsg.error.message).not.toBe('Invalid input');
    expect(jFastMsg.error.message.length).toBeGreaterThan(0);

    // 10. General body path sets ctx._schemaFilter when responseFilter && ctx._inPipeline is true (line 810)
    const cGenIn = makeCtxWithCustomJson(() => ({ a: 1 }), {}, true);
    genWithResp(cGenIn, () => new Response('ok'));
    expect(cGenIn._schemaFilter).toBeDefined();

    // 11. Async !bodyCheck path invokes next() and returns its value once validateSyncParts resolves undefined (line 667)
    const asyncNoBodyMw = schemaValidator({
      params: makeStd(async (v: any) => ({ value: v })),
      response: Type.Object({ ok: Type.Boolean() })
    });
    let nextRan = false;
    const asyncNextRes = await asyncNoBodyMw(makeCtx('http://x/api', {}, { id: '1' }), () => {
      nextRan = true;
      return new Response('from-next');
    });
    expect(nextRan).toBe(true);
    expect(await asyncNextRes.text()).toBe('from-next');

    // 12. coerceFields(): non-string array [42] stays an array (line 521) and non-union Zod _def.options is not treated as ZodUnion (line 447)
    const arrStay = coerceFields({ arr: [42] }, { type: 'object', properties: { arr: { type: 'number' } } });
    expect(arrStay.arr).toEqual([42]);
    const fakeZodNonUnion = {
      type: 'object',
      properties: {
        x: { _def: { typeName: 'ZodCustom', options: [{ type: 'number' }] } }
      }
    };
    expect(coerceFields({ x: '12' }, fakeZodNonUnion).x).toBe('12');

    // 13. Omitted query array key must stay absent (all.length > 0, not >= 0, line 621)
    const qOptArrMw = schemaValidator({
      query: { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } } }
    });
    const cQMissing = makeCtx('http://x/api');
    await qOptArrMw(cQMissing, undefined as any);
    expect(Object.hasOwn(cQMissing._query!, 'tags')).toBe(false);
  });

  it('TypeBox knows the formats of BareJS', async () => {
    const mw = typebox(Type.Object({ mail: Type.String({ format: 'email' }) }));
    const go = (mail: string) => mw(jsonReq(JSON.stringify({ mail })) as any, () => new Response('ok'));
    expect([(await go('a@b.co')).status, (await go('ab.co')).status]).toEqual([200, 400]);
  });
});
