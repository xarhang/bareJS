import { describe, expect, it } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { z } from 'zod';
import {
  DEFAULT_FORMATS,
  compileNativeCheck,
  createNativeMemo,
  isNativeRefSchema,
  resolveRef,
  tupleParts
} from '../src/security/native-schema';
import {
  createProjectorEngine,
  isStatusResponseMap
} from '../src/security/response-projector';
import { compileSingleSchema, unwrapSchema } from '../src/security/validators';

const { compileProjector } = createProjectorEngine({ compileSingleSchema, unwrapSchema });

describe('Mutation coverage: native-schema.ts', () => {
  it('verifies DEFAULT_FORMATS exact boundaries (email, uuid, uri, url, date, time, date-time, ipv4, ipv6, hostname)', () => {
    // email: empty, 320 vs 321, @ at 0, multiple @, local 64 vs 65, domain 255 vs 256, space, no-dot
    expect(DEFAULT_FORMATS.email!('')).toBe(false);
    expect(DEFAULT_FORMATS.email!('@example.com')).toBe(false);
    expect(DEFAULT_FORMATS.email!('a@b@c.com')).toBe(false);
    expect(DEFAULT_FORMATS.email!('a b@example.com')).toBe(false);
    expect(DEFAULT_FORMATS.email!('a@localhost')).toBe(false);
    expect(DEFAULT_FORMATS.email!(`${'a'.repeat(64)}@example.com`)).toBe(true);
    expect(DEFAULT_FORMATS.email!(`${'a'.repeat(65)}@example.com`)).toBe(false);
    const dom255 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.io`;
    expect(dom255.length).toBe(255);
    expect(DEFAULT_FORMATS.email!(`a@${dom255}`)).toBe(true);
    expect(DEFAULT_FORMATS.email!(`a@${dom255}x`)).toBe(false);
    const email320 = `${'a'.repeat(64)}@${dom255}`;
    expect(email320.length).toBe(320);
    expect(DEFAULT_FORMATS.email!(email320)).toBe(true);
    expect(DEFAULT_FORMATS.email!(`${'a'.repeat(64)}@${dom255}x`)).toBe(false);

    // uuid, uri, url
    expect(DEFAULT_FORMATS.uuid!('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(DEFAULT_FORMATS.uuid!('not-a-uuid')).toBe(false);
    expect(DEFAULT_FORMATS.uri!('ftp://example.com/a')).toBe(true);
    expect(DEFAULT_FORMATS.uri!('not a uri')).toBe(false);
    expect(DEFAULT_FORMATS.url!('http://example.com')).toBe(true);
    expect(DEFAULT_FORMATS.url!('https://example.com')).toBe(true);
    expect(DEFAULT_FORMATS.url!('ftp://example.com')).toBe(false);
    expect(DEFAULT_FORMATS.url!('bad')).toBe(false);

    // date: month 0/1/12/13, day 0/1/31/32, leap year Feb 29
    expect(DEFAULT_FORMATS.date!('2024-02-29')).toBe(true);
    expect(DEFAULT_FORMATS.date!('2023-02-29')).toBe(false);
    expect(DEFAULT_FORMATS.date!('2024-00-10')).toBe(false);
    expect(DEFAULT_FORMATS.date!('2024-01-01')).toBe(true);
    expect(DEFAULT_FORMATS.date!('2024-12-31')).toBe(true);
    expect(DEFAULT_FORMATS.date!('2024-13-01')).toBe(false);
    expect(DEFAULT_FORMATS.date!('2024-01-00')).toBe(false);
    expect(DEFAULT_FORMATS.date!('2024-01-32')).toBe(false);
    expect(DEFAULT_FORMATS.date!('2024-04-31')).toBe(false);
    expect(DEFAULT_FORMATS.date!('bad')).toBe(false);

    // time: h 0/23/24, m 0/59/60, s 0/59/60, tzH 0/23/24, tzM 0/59/60, with/without tz
    expect(DEFAULT_FORMATS.time!('00:00:00')).toBe(true);
    expect(DEFAULT_FORMATS.time!('23:59:59Z')).toBe(true);
    expect(DEFAULT_FORMATS.time!('23:59:59.123+23:59')).toBe(true);
    expect(DEFAULT_FORMATS.time!('00:00:00-00:00')).toBe(true);
    expect(DEFAULT_FORMATS.time!('24:00:00')).toBe(false);
    expect(DEFAULT_FORMATS.time!('00:60:00')).toBe(false);
    expect(DEFAULT_FORMATS.time!('00:00:60')).toBe(false);
    expect(DEFAULT_FORMATS.time!('12:00:00+24:00')).toBe(false);
    expect(DEFAULT_FORMATS.time!('12:00:00+00:60')).toBe(false);
    expect(DEFAULT_FORMATS.time!('bad')).toBe(false);

    // date-time
    expect(DEFAULT_FORMATS['date-time']!('2024-02-29T23:59:59Z')).toBe(true);
    expect(DEFAULT_FORMATS['date-time']!('2024-02-29t00:00:00+23:59')).toBe(true);
    expect(DEFAULT_FORMATS['date-time']!('2024-02-29T00:00:00')).toBe(false);
    expect(DEFAULT_FORMATS['date-time']!('2023-02-29T00:00:00Z')).toBe(false);
    expect(DEFAULT_FORMATS['date-time']!('2024-01-01T24:00:00Z')).toBe(false);
    expect(DEFAULT_FORMATS['date-time']!('2024-01-01T00:00:00+24:00')).toBe(false);
    expect(DEFAULT_FORMATS['date-time']!('2024-01-01T00:00:00+00:60')).toBe(false);
    expect(DEFAULT_FORMATS['date-time']!('bad')).toBe(false);

    // ipv4
    expect(DEFAULT_FORMATS.ipv4!('192.168.0.1')).toBe(true);
    expect(DEFAULT_FORMATS.ipv4!('256.0.0.1')).toBe(false);

    // ipv6: len 1/2/45/46, double ::, :::, leading/trailing :, IPv4 tail with/without ::, group count <8 vs ===8
    expect(DEFAULT_FORMATS.ipv6!(':')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('::')).toBe(true);
    expect(DEFAULT_FORMATS.ipv6!(':::')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1::2::3')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!(':1:2:3:4:5:6:7:8')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1:2:3:4:5:6:7:8:')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1::2:')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1:2:3:4:5:6:7:8')).toBe(true);
    expect(DEFAULT_FORMATS.ipv6!('1:2:3:4:5:6:7')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1:2:3:4:5:6:7:8:9')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1:2:3:4:5:6:7::8')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1:2:3:4:5:6::8')).toBe(true);
    expect(DEFAULT_FORMATS.ipv6!('::ffff:192.0.2.128')).toBe(true);
    expect(DEFAULT_FORMATS.ipv6!('::ffff:999.0.2.128')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('2001:db8:0:0:0:0:192.0.2.1')).toBe(true);
    expect(DEFAULT_FORMATS.ipv6!('2001:db8:0:0:0:0:192.0.2.999')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('zzzz::1')).toBe(false);
    expect(DEFAULT_FORMATS.ipv6!('1::zzzz')).toBe(false);
    // Exact 45 chars valid vs 46 chars invalid
    const ipv6_45 = '0000:0000:0000:0000:0000:ffff:192.168.100.228';
    expect(ipv6_45.length).toBe(45);
    expect(DEFAULT_FORMATS.ipv6!(ipv6_45)).toBe(true);
    expect(DEFAULT_FORMATS.ipv6!(`${ipv6_45}0`)).toBe(false);

    // hostname: 253 vs 254
    const h253 = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(h253.length).toBe(253);
    expect(DEFAULT_FORMATS.hostname!(h253)).toBe(true);
    expect(DEFAULT_FORMATS.hostname!(`${h253}x`)).toBe(false);
    expect(DEFAULT_FORMATS.hostname!('-bad.com')).toBe(false);
  });

  it('exercises tupleParts(), resolveRef(), findSchemaByName(), and isNativeRefSchema()', () => {
    // tupleParts
    expect(tupleParts({ prefixItems: [{ type: 'string' }], items: false })).toEqual({ prefix: [{ type: 'string' }], rest: false });
    expect(tupleParts({ prefixItems: [{ type: 'string' }], items: [{ type: 'number' }] })).toEqual({ prefix: [{ type: 'string' }], rest: undefined });
    expect(tupleParts({ items: [{ type: 'string' }], additionalItems: { type: 'number' } })).toEqual({ prefix: [{ type: 'string' }], rest: { type: 'number' } });
    expect(tupleParts({ items: { type: 'boolean' } })).toEqual({ prefix: [], rest: { type: 'boolean' } });

    // resolveRef
    expect(resolveRef('#', null)).toBeUndefined();
    expect(resolveRef(123 as any, {})).toBeUndefined();
    const root: any = {
      $id: 'https://example.test/root',
      $defs: {
        'a/b~c': { type: 'string' },
        'with space': { type: 'number' },
        'lit%20pct': { type: 'boolean' },
        badConst: { const: { $id: 'skipMe', type: 'null' } },
        anchored: { $anchor: 'anc', type: 'integer' },
        named: { $id: 'subId', type: 'string' }
      },
      definitions: {
        legacy: { type: 'object' }
      }
    };
    root.cycle = root;
    expect(resolveRef('#', root)).toBe(root);
    expect(resolveRef('https://example.test/root#/$defs/named', root)).toBe(root.$defs.named);
    expect(resolveRef('#/$defs/a~1b~0c', root)).toBe(root.$defs['a/b~c']);
    expect(resolveRef('#/$defs/with%20space', root)).toBe(root.$defs['with space']);
    expect(resolveRef('#/$defs/lit%20pct', root)).toBe(root.$defs['lit%20pct']);
    expect(resolveRef('#/$defs/%ZZ', root)).toBeUndefined();
    expect(resolveRef('#/$defs/__proto__', root)).toBeUndefined();
    expect(resolveRef('#/$defs/constructor', root)).toBeUndefined();
    expect(resolveRef('#/$defs/prototype', root)).toBeUndefined();
    expect(resolveRef('#/$defs/missing/deep', root)).toBeUndefined();
    expect(resolveRef('legacy', root)).toBe(root.definitions.legacy);
    expect(resolveRef('with space', root)).toBe(root.$defs['with space']);
    expect(resolveRef('#anc', root)).toBe(root.$defs.anchored);
    expect(resolveRef('subId', root)).toBe(root.$defs.named);
    expect(resolveRef('skipMe', root)).toBeUndefined();

    // isNativeRefSchema
    expect(isNativeRefSchema({ type: 'object', properties: { a: { type: 'string' } } })).toBe(false);
    const refOk: any = { $defs: { A: { type: 'number' } }, $ref: '#/$defs/A' };
    refOk.self = refOk;
    expect(isNativeRefSchema(refOk)).toBe(true);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', [Symbol.for('TypeBox.Kind')]: 'Date' })).toBe(false);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', [Symbol.for('TypeBox.Transform')]: {} })).toBe(false);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', unevaluatedProperties: false })).toBe(false);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', unevaluatedProperties: true })).toBe(true);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', const: { unevaluatedProperties: false } })).toBe(true);
  });

  it('exercises prepareSchema(), compileNativeCheck(), numbers, strings, arrays, objects, combinators, and recursion limits', () => {
    // Unsupported keywords & unresolved $ref
    expect(() => compileNativeCheck({ unevaluatedProperties: false })).toThrow('not supported');
    expect(() => compileNativeCheck({ $dynamicRef: '#foo' })).toThrow('not supported');
    expect(() => compileNativeCheck({ $ref: '#/$defs/Nope' })).toThrow('cannot be resolved');
    expect(() => compileNativeCheck({ unevaluatedItems: true })).not.toThrow();

    // schema === false and non-object schema
    expect(compileNativeCheck(false)('x').ok).toBe(false);
    expect(compileNativeCheck(null as any)('x').ok).toBe(false);
    expect(compileNativeCheck({ type: 'object', properties: { bad: false } })({ bad: 1 }).ok).toBe(false);
    expect(compileNativeCheck({ type: 'object', properties: { ok: true } })({ ok: 'anything' }).ok).toBe(true);

    // Numeric constraints & isMultipleOf (integer, decimal dec<=12, scientific, dec>12 fallback, huge, non-finite)
    const multInt = compileNativeCheck({ type: 'number', multipleOf: 5 });
    expect(multInt(10).ok).toBe(true);
    expect(multInt(11).ok).toBe(false);
    expect(multInt(NaN).ok).toBe(false);
    expect(multInt(Infinity).ok).toBe(false);

    const multDec = compileNativeCheck({ type: 'number', multipleOf: 0.1 });
    expect(multDec(0.3).ok).toBe(true);
    expect(multDec(0.35).ok).toBe(false);

    const multSci = compileNativeCheck({ type: 'number', multipleOf: 1e-5 });
    expect(multSci(3e-5).ok).toBe(true);
    expect(multSci(3.5e-5).ok).toBe(false);

    const multDeepDec = compileNativeCheck({ type: 'number', multipleOf: 1e-13 });
    expect(multDeepDec(5e-13).ok).toBe(true);

    const multZero = compileNativeCheck({ type: 'number', multipleOf: 0 });
    expect(multZero(123).ok).toBe(true);

    const numBounds = compileNativeCheck({
      type: 'number',
      minimum: 10,
      maximum: 20,
      exclusiveMinimum: true,
      exclusiveMaximum: true
    });
    expect(numBounds(10).ok).toBe(false);
    expect(numBounds(10.1).ok).toBe(true);
    expect(numBounds(19.9).ok).toBe(true);
    expect(numBounds(20).ok).toBe(false);
    expect(numBounds(Infinity).ok).toBe(false);

    const numExNum = compileNativeCheck({ type: 'number', exclusiveMinimum: 1, exclusiveMaximum: 5 });
    expect(numExNum(1).ok).toBe(false);
    expect(numExNum(2).ok).toBe(true);
    expect(numExNum(4).ok).toBe(true);
    expect(numExNum(5).ok).toBe(false);

    const intCheck = compileNativeCheck({ type: 'integer' });
    expect(intCheck(3).ok).toBe(true);
    expect(intCheck(3.5).ok).toBe(false);

    // String constraints: minLength, maxLength, pattern, format (known + unknown)
    const strCheck = compileNativeCheck({ type: 'string', minLength: 2, maxLength: 5, pattern: '^[a-z]+$' });
    expect(strCheck('a').ok).toBe(false);
    expect(strCheck('ab').ok).toBe(true);
    expect(strCheck('abcde').ok).toBe(true);
    expect(strCheck('abcdef').ok).toBe(false);
    expect(strCheck('AB').ok).toBe(false);
    expect(compileNativeCheck({ type: 'string', format: 'email' })('a@b.co').ok).toBe(true);
    expect(compileNativeCheck({ type: 'string', format: 'email' })('nope').ok).toBe(false);
    expect(compileNativeCheck({ type: 'string', format: 'custom-unknown-fmt' })('ok').ok).toBe(true);

    // matchesJsonType: array of types, null, object vs array, boolean
    const multiType = compileNativeCheck({ type: ['string', 'null', 'integer'] });
    expect(multiType('hi').ok).toBe(true);
    expect(multiType(null).ok).toBe(true);
    expect(multiType(4).ok).toBe(true);
    expect(multiType(4.5).ok).toBe(false);
    expect(compileNativeCheck({ type: 'object' })([]).ok).toBe(false);
    expect(compileNativeCheck({ type: 'object' })(null).ok).toBe(false);
    expect(compileNativeCheck({ type: 'array' })({}).ok).toBe(false);
    expect(compileNativeCheck({ type: 'boolean' })(true).ok).toBe(true);
    expect(compileNativeCheck({ type: 'boolean' })('true').ok).toBe(false);

    // const / enum / jsonDeepEqual / uniqueItems / jsonToken
    const deepConst = compileNativeCheck({ const: { a: [1, { b: 2 }], c: null } });
    expect(deepConst({ a: [1, { b: 2 }], c: null }).ok).toBe(true);
    expect(deepConst({ a: [1, { b: 3 }], c: null }).ok).toBe(false);
    expect(deepConst({ a: [1], c: null }).ok).toBe(false);
    expect(deepConst({ a: [1, { b: 2 }] }).ok).toBe(false);
    expect(deepConst({ a: [1, { b: 2 }], c: null, d: 1 }).ok).toBe(false);
    expect(deepConst({ a: [1, { b: 2 }], extra: 1 }).ok).toBe(false);
    expect(deepConst([]).ok).toBe(false);

    const enumCheck = compileNativeCheck({ enum: [{ a: 1 }, [1, 2], 'x'] });
    expect(enumCheck({ a: 1 }).ok).toBe(true);
    expect(enumCheck([1, 2]).ok).toBe(true);
    expect(enumCheck([2, 1]).ok).toBe(false);

    const uniqCheck = compileNativeCheck({ type: 'array', minItems: 2, maxItems: 4, uniqueItems: true });
    expect(uniqCheck([1]).ok).toBe(false);
    expect(uniqCheck([1, 2, 3, 4, 5]).ok).toBe(false);
    expect(uniqCheck([0, -0]).ok).toBe(false);
    expect(uniqCheck([1, '1']).ok).toBe(true);
    expect(uniqCheck([{ a: 1, b: 2 }, { b: 2, a: 1 }]).ok).toBe(false);
    const sharedObj = { x: 1 };
    expect(uniqCheck([sharedObj, sharedObj]).ok).toBe(false);
    expect(uniqCheck([[1, 2], [1, 3]]).ok).toBe(true);

    // Array prefixItems / items: false / contains (minContains, maxContains)
    const tupCheck = compileNativeCheck({ type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: false });
    expect(tupCheck(['a', 1]).ok).toBe(true);
    expect(tupCheck(['a', 'b']).ok).toBe(false);
    expect(tupCheck(['a', 1, 2]).ok).toBe(false);

    const contCheck = compileNativeCheck({ type: 'array', contains: { type: 'number' }, minContains: 2, maxContains: 3 });
    expect(contCheck([1, 'a']).ok).toBe(false);
    expect(contCheck([1, 2, 'a']).ok).toBe(true);
    expect(contCheck([1, 2, 3]).ok).toBe(true);
    expect(contCheck([1, 2, 3, 4]).ok).toBe(false);
    expect(compileNativeCheck({ type: 'array', contains: { type: 'number' } })([1]).ok).toBe(true);
    expect(compileNativeCheck({ type: 'array', contains: { type: 'number' } })(['a']).ok).toBe(false);

    // Combinators: not, allOf, anyOf, oneOf, if/then/else
    expect(compileNativeCheck({ not: { type: 'string' } })(123).ok).toBe(true);
    expect(compileNativeCheck({ not: { type: 'string' } })('no').ok).toBe(false);
    expect(compileNativeCheck({ allOf: [{ type: 'number', minimum: 0 }, { maximum: 10 }] })(5).ok).toBe(true);
    expect(compileNativeCheck({ allOf: [{ type: 'number', minimum: 0 }, { maximum: 10 }] })(11).ok).toBe(false);
    expect(compileNativeCheck({ anyOf: [{ type: 'string' }, { type: 'number' }] })('ok').ok).toBe(true);
    expect(compileNativeCheck({ anyOf: [{ type: 'string' }, { type: 'number' }] })(true).ok).toBe(false);
    expect(compileNativeCheck({ oneOf: [{ type: 'number', minimum: 0 }, { type: 'number', maximum: 10 }] })(5).ok).toBe(false);
    expect(compileNativeCheck({ oneOf: [{ type: 'number', minimum: 0 }, { type: 'number', maximum: 10 }] })(15).ok).toBe(true);
    expect(compileNativeCheck({ oneOf: [{ type: 'string' }, { type: 'boolean' }] })(5).ok).toBe(false);

    const ifElse = compileNativeCheck({
      if: { type: 'object', properties: { kind: { const: 'a' } }, required: ['kind'] },
      then: { required: ['aVal'] },
      else: { required: ['bVal'] }
    });
    expect(ifElse({ kind: 'a', aVal: 1 }).ok).toBe(true);
    expect(ifElse({ kind: 'a' }).ok).toBe(false);
    expect(ifElse({ kind: 'b', bVal: 2 }).ok).toBe(true);
    expect(ifElse({ kind: 'b' }).ok).toBe(false);

    // Object: minProperties, maxProperties, required (with/without type), topRequireAll + TypeBox.Optional,
    // patternProperties, propertyNames, dependentRequired, dependentSchemas, dependencies, additionalProperties
    const objProps = compileNativeCheck({
      type: 'object',
      minProperties: 1,
      maxProperties: 3,
      properties: {
        a: { type: 'string' },
        b: { [Symbol.for('TypeBox.Optional')]: 'Optional', type: 'number' }
      }
    });
    expect(objProps({}).ok).toBe(false);
    expect(objProps({ a: 'ok' }).ok).toBe(true);
    expect(objProps({ a: 'ok', b: 1, c: 2, d: 3 }).ok).toBe(false);
    expect(objProps({ b: 1 }).ok).toBe(false);

    const reqNoType = compileNativeCheck({ type: 'object', required: ['x'] });
    expect(reqNoType({}).error.message).toContain('Missing required field');
    expect(reqNoType({ x: undefined }).ok).toBe(false);
    const reqWithType = compileNativeCheck({ type: 'object', required: ['x'], properties: { x: { type: 'number' } } });
    expect(reqWithType({}).error.message).toContain('must be of type number');

    const patProp = compileNativeCheck({
      type: 'object',
      patternProperties: { '^n_': { type: 'number' } },
      propertyNames: { minLength: 2 },
      additionalProperties: false
    });
    expect(patProp({ n_1: 5 }).ok).toBe(true);
    expect(patProp({ n_1: 'bad' }).ok).toBe(false);
    expect(patProp({ z: 1 }).ok).toBe(false);
    expect(patProp({ ok: 1 }).ok).toBe(false);

    const addSchema = compileNativeCheck({
      type: 'object',
      properties: { id: { type: 'number' } },
      additionalProperties: { type: 'string' }
    });
    expect(addSchema({ id: 1, extra: 'ok' }).ok).toBe(true);
    expect(addSchema({ id: 1, extra: 2 }).ok).toBe(false);

    const deps = compileNativeCheck({
      type: 'object',
      dependentRequired: { a: ['b'] },
      dependentSchemas: { c: { required: ['d'] } },
      dependencies: { e: ['f'] }
    });
    expect(deps({ a: 1 }).ok).toBe(false);
    expect(deps({ a: 1, b: 2 }).ok).toBe(true);
    expect(deps({ c: 1 }).ok).toBe(false);
    expect(deps({ c: 1, d: 2 }).ok).toBe(true);
    expect(deps({ e: 1 }).ok).toBe(false);
    expect(deps({ e: 1, f: 2 }).ok).toBe(true);

    // $ref memoized object vs primitive & depth > 1000 (with & without memo)
    const recDef: any = {
      $defs: {
        Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } },
        Num: { type: 'number' }
      },
      type: 'object',
      properties: { n: { $ref: '#/$defs/Num' }, node: { $ref: '#/$defs/Node' } }
    };
    const recCheck = compileNativeCheck(recDef);
    expect(recCheck({ n: 5, node: {} }).ok).toBe(true);
    expect(recCheck({ n: 'bad' }).ok).toBe(false);
    const memo = createNativeMemo();
    expect(recCheck({ n: 5, node: { next: {} } }, memo).ok).toBe(true);

    let deep: any = {};
    for (let i = 0; i < 1005; i++) deep = { next: deep };
    const deepNodeCheck = compileNativeCheck({ $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } }, $ref: '#/$defs/N' });
    expect(deepNodeCheck(deep).ok).toBe(false);
    expect(deepNodeCheck(deep).error.message).toContain('nested too deeply');
    expect(() => deepNodeCheck(deep, createNativeMemo())).toThrow(RangeError);
  });
});

describe('Mutation coverage: response-projector.ts', () => {
  it('checks isStatusResponseMap() across all rejection markers and valid maps', () => {
    expect(isStatusResponseMap(null)).toBe(false);
    expect(isStatusResponseMap('str')).toBe(false);
    expect(isStatusResponseMap([])).toBe(false);
    expect(isStatusResponseMap({})).toBe(false);
    expect(isStatusResponseMap({ 99: {} })).toBe(false);
    expect(isStatusResponseMap({ 600: {} })).toBe(false);
    expect(isStatusResponseMap({ '200.5': {} })).toBe(false);
    expect(isStatusResponseMap({ '~standard': {} })).toBe(false);
    expect(isStatusResponseMap({ _def: {} })).toBe(false);
    expect(isStatusResponseMap({ parse: () => {} })).toBe(false);
    expect(isStatusResponseMap({ type: 'object' })).toBe(false);
    expect(isStatusResponseMap({ properties: {} })).toBe(false);
    expect(isStatusResponseMap({ anyOf: [] })).toBe(false);
    expect(isStatusResponseMap({ oneOf: [] })).toBe(false);
    expect(isStatusResponseMap({ allOf: [] })).toBe(false);
    expect(isStatusResponseMap({ $ref: '#' })).toBe(false);
    expect(isStatusResponseMap({ [Symbol.for('TypeBox.Kind')]: 'Object' })).toBe(false);
    expect(isStatusResponseMap({ 100: Type.String(), 200: Type.Object({ ok: Type.Boolean() }), 599: Type.Null() })).toBe(true);
  });

  it('exercises JIT path, Standard Schema jsonSchema.output, Zod null, 2D arrays, forbidden keys, and depth > 20 fallback', () => {
    // Zod & invalid schemas return null
    expect(compileProjector(null)).toBeNull();
    expect(compileProjector(z.object({ a: z.string() }))).toBeNull();

    // Standard Schema with jsonSchema.output
    expect(compileProjector({ '~standard': { version: 1, vendor: 'v', validate: (v: any) => ({ value: v }) } })).toBeNull();
    expect(compileProjector({ '~standard': { version: 1, vendor: 'v', validate: (v: any) => ({ value: v }), jsonSchema: { output: () => { throw new Error('no'); } } } })).toBeNull();
    expect(compileProjector({ '~standard': { version: 1, vendor: 'v', validate: (v: any) => ({ value: v }), jsonSchema: { output: () => [] } } })).toBeNull();
    expect(compileProjector({ '~standard': { version: 1, vendor: 'v', validate: (v: any) => ({ value: v }), jsonSchema: { output: () => null } } })).toBeNull();
    const stdProj = compileProjector({
      '~standard': {
        version: 1,
        vendor: 'v',
        validate: (v: any) => ({ value: v }),
        jsonSchema: { output: () => ({ type: 'object', properties: { id: { type: 'number' } } }) }
      }
    })!;
    expect(stdProj({ id: 1, secret: 'x' })).toEqual({ id: 1 });

    // JIT object + nested object + 2D array + forbidden keys + non-object inputs
    const objProps: Record<string, any> = {
      name: { type: 'string' },
      nested: { type: 'object', properties: { ok: { type: 'boolean' } } },
      matrix: { type: 'array', items: { type: 'array', items: { type: 'object', properties: { v: { type: 'number' } } } } },
      constructor: { type: 'string' },
      prototype: { type: 'string' }
    };
    Object.defineProperty(objProps, '__proto__', { enumerable: true, value: { type: 'string' } });
    const jitProj = compileProjector({ type: 'object', properties: objProps })!;
    expect(jitProj(null)).toBeNull();
    expect(jitProj([1, 2])).toEqual([1, 2]);
    expect(jitProj({
      name: 'a',
      secret: 'drop',
      nested: { ok: true, s: 1 },
      matrix: [[{ v: 1, drop: 2 }, 'raw'], 'not-arr']
    })).toEqual({
      name: 'a',
      nested: { ok: true },
      matrix: [[{ v: 1 }, 'raw'], 'not-arr']
    });
    expect(jitProj({ name: 'a', nested: 'not-obj', matrix: 'not-arr' })).toEqual({
      name: 'a',
      nested: 'not-obj',
      matrix: 'not-arr'
    });

    // Top-level array of objects (JIT) vs top-level 2D array (interpreted)
    const arrProj = compileProjector({ type: 'array', items: { type: 'object', properties: { k: { type: 'number' } } } })!;
    expect(arrProj('not-arr')).toBe('not-arr');
    expect(arrProj([{ k: 1, secret: 2 }, 'prim', [1]])).toEqual([{ k: 1 }, 'prim', [1]]);

    const arr2dProj = compileProjector({ type: 'array', items: { type: 'array', items: { type: 'object', properties: { k: { type: 'number' } } } } })!;
    expect(arr2dProj([[{ k: 1, s: 2 }]])).toEqual([[{ k: 1 }]]);

    // Depth > 20 falls back cleanly to interpreted projector
    let deepSchema: any = { type: 'object', properties: { leaf: { type: 'number' } } };
    let deepVal: any = { leaf: 7, drop: 'x' };
    for (let i = 0; i < 23; i++) {
      deepSchema = { type: 'object', properties: { n: deepSchema } };
      deepVal = { n: deepVal, drop: 'y' };
    }
    const deepProj = compileProjector(deepSchema)!;
    let cur = deepProj(deepVal);
    for (let i = 0; i < 23; i++) {
      expect('drop' in cur).toBe(false);
      cur = cur.n;
    }
    expect(cur).toEqual({ leaf: 7 });
  });

  it('exercises interpreted path ($ref, allOf, oneOf, anyOf, patternProperties, additionalProperties, strict stripping/narrowing, depth 256)', () => {
    // allOf + patternProperties + additionalProperties schema & true
    const mergedProj = compileProjector({
      allOf: [
        { type: 'object', properties: { id: { type: 'number' } } },
        { type: 'object', patternProperties: { '^meta_': { type: 'object', properties: { v: { type: 'string' } } } } }
      ]
    })!;
    expect(mergedProj({ id: 1, meta_a: { v: 'ok', drop: 1 }, extra: 9 })).toEqual({ id: 1, meta_a: { v: 'ok' } });

    // Invalid regex in patternProperties is safely ignored in objectMember()
    const stubEngine = createProjectorEngine({ compileSingleSchema: () => () => ({ ok: true }), unwrapSchema });
    const badPatProj = stubEngine.compileProjector({
      type: 'object',
      patternProperties: { '[bad': { type: 'string' }, '^ok_': { type: 'string' } }
    })!;
    expect(badPatProj({ ok_1: 'v', bad: 1 })).toEqual({ ok_1: 'v' });

    const addTrueProj = compileProjector({
      type: 'object',
      properties: { id: { type: 'number' } },
      additionalProperties: true
    })!;
    expect(addTrueProj({ id: 1, open: 2 })).toEqual({ id: 1 });

    const addObjProj = compileProjector({
      type: 'object',
      properties: { id: { type: 'number' } },
      additionalProperties: { type: 'object', properties: { k: { type: 'string' } } }
    })!;
    expect(addObjProj({ id: 1, ext: { k: 'v', s: 'secret' } })).toEqual({ id: 1, ext: { k: 'v' } });

    // oneOf (strict branch stripping, ambiguous 2 matches, 0 matches)
    const oneOfProj = compileProjector({
      oneOf: [
        { type: 'object', properties: { kind: { const: 'a' }, x: { type: 'number' } }, required: ['kind', 'x'], additionalProperties: false },
        { type: 'object', properties: { kind: { const: 'b' }, y: { type: 'string' } }, required: ['kind', 'y'], additionalProperties: false }
      ]
    })!;
    expect(oneOfProj({ kind: 'a', x: 1, secret: 'drop' })).toEqual({ kind: 'a', x: 1 });
    expect(oneOfProj({ kind: 'b', y: 'hi', secret: 'drop' })).toEqual({ kind: 'b', y: 'hi' });
    expect(oneOfProj({ kind: 'c', z: 1 })).toEqual({ kind: 'c', z: 1 });

    // Nested strict object (hasStrictInside) inside anyOf
    const nestedStrictProj = compileProjector({
      anyOf: [
        {
          type: 'object',
          properties: {
            inner: { type: 'object', properties: { pub: { type: 'number' } }, required: ['pub'], additionalProperties: false }
          },
          required: ['inner']
        },
        {
          type: 'object',
          properties: { other: { type: 'string' } },
          required: ['other'],
          additionalProperties: false
        }
      ]
    })!;
    expect(nestedStrictProj({ inner: { pub: 1, priv: 2 } })).toEqual({ inner: { pub: 1 } });

    // acceptsUnnamed narrowing: strict branch + open record branch in oneOf/anyOf
    const narrowProj = compileProjector({
      anyOf: [
        { type: 'object', properties: { a: { type: 'number' }, extra: {} }, required: ['a'], additionalProperties: false },
        { type: 'object', properties: { a: { type: 'number' }, b: { type: 'string' } }, required: ['a', 'b'], additionalProperties: false }
      ]
    })!;
    expect(narrowProj({ a: 1, b: 'ok', leak: 'drop' })).toEqual({ a: 1, b: 'ok' });

    // Two strict branches whose combined fields fail both in anyOf
    const disjointProj = compileProjector({
      oneOf: [
        { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a'], additionalProperties: false },
        { type: 'object', properties: { a: { type: 'number' }, c: { type: 'string' } }, required: ['a'], additionalProperties: false }
      ]
    })!;
    expect(disjointProj({ a: 1, b: 2, c: 'x' })).toEqual({ a: 1, b: 2, c: 'x' });

    // Array combinators through $ref, allOf, anyOf, oneOf, prefixItems
    const arrCombProj = compileProjector({
      $defs: { Item: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'], additionalProperties: false } },
      allOf: [
        { type: 'array', prefixItems: [{ $ref: '#/$defs/Item' }], items: { $ref: '#/$defs/Item' } },
        { type: 'array', items: { type: 'object', properties: { tag: { type: 'string' } } } }
      ]
    })!;
    expect(arrCombProj([{ id: 1, tag: 't', secret: 'drop' }])).toEqual([{ id: 1, tag: 't' }]);

    // $ref cycle / MAX_PROJECT_DEPTH = 256 throws RangeError
    const recSchema = { $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } }, $ref: '#/$defs/N' };
    const recProj = compileProjector(recSchema)!;
    let deepObj: any = { leaf: 1 };
    for (let i = 0; i < 270; i++) deepObj = { next: deepObj };
    expect(() => recProj(deepObj)).toThrow(RangeError);
  });

  it('kills remaining non-equivalent mutants in native-schema.ts', () => {
    // decimalsOf eIdx !== -1 (String(1e-7) === '1e-7') & dec === 12 boundary & non-safe-int fallback & q=Infinity
    const mSci = compileNativeCheck({ type: 'number', multipleOf: 1e-7 });
    expect(mSci(3e-7).ok).toBe(true);
    expect(mSci(3.5e-7).ok).toBe(false);
    const mDec12 = compileNativeCheck({ type: 'number', multipleOf: 1e-11 });
    expect(mDec12(3e-11).ok).toBe(true);
    expect(mDec12(3.5e-11).ok).toBe(false);
    expect(compileNativeCheck({ type: 'number', multipleOf: -2 })(4).ok).toBe(true);
    expect(compileNativeCheck({ type: 'number', multipleOf: 0.5 })(1e16).ok).toBe(true);
    expect(compileNativeCheck({ multipleOf: 1e-308 })(1e308).ok).toBe(false);

    // matchesJsonType: number NaN/Infinity, nested object vs array/null/string
    const numOnly = compileNativeCheck({ type: 'number' });
    expect(numOnly(NaN).ok).toBe(false);
    expect(numOnly(Infinity).ok).toBe(false);
    expect(numOnly(42).ok).toBe(true);
    expect(numOnly('42').ok).toBe(false);
    const nestedObj = compileNativeCheck({ type: 'object', properties: { obj: { type: 'object' } } });
    expect(nestedObj({ obj: null }).ok).toBe(false);
    expect(nestedObj({ obj: [] }).ok).toBe(false);
    expect(nestedObj({ obj: 'x' }).ok).toBe(false);
    expect(nestedObj({ obj: {} }).ok).toBe(true);

    // jsonDeepEqual array vs object, null, primitive
    const arrConst = compileNativeCheck({ const: [1, 2] });
    expect(arrConst({}).ok).toBe(false);
    expect(arrConst(null).ok).toBe(false);
    expect(arrConst('str').ok).toBe(false);
    expect(arrConst(undefined).ok).toBe(false);
    expect(arrConst([1, 2]).ok).toBe(true);
    const objConst = compileNativeCheck({ const: { a: 1 } });
    expect(objConst([]).ok).toBe(false);
    expect(objConst(null).ok).toBe(false);

    // jsonToken uniqueItems distinct numbers (kills v === 0 ? 0 : String(v) equality flip)
    const uniq = compileNativeCheck({ type: 'array', uniqueItems: true });
    expect(uniq([1, 2]).ok).toBe(true);
    expect(uniq([0, -0]).ok).toBe(false);
    expect(uniq([1, 1]).ok).toBe(false);

    // findSchemaByName skips enum, default, examples
    const skipRoot: any = {
      const: { $id: 'skipConst' },
      enum: [{ $id: 'skipEnum' }],
      default: { $id: 'skipDefault' },
      examples: [{ $id: 'skipExamples' }]
    };
    expect(resolveRef('skipConst', skipRoot)).toBeUndefined();
    expect(resolveRef('skipEnum', skipRoot)).toBeUndefined();
    expect(resolveRef('skipDefault', skipRoot)).toBeUndefined();
    expect(resolveRef('skipExamples', skipRoot)).toBeUndefined();

    // resolveRef blocks __proto__, constructor, prototype even when own properties exist
    const hostDefs: any = { constructor: { type: 'string' }, prototype: { type: 'string' } };
    Object.defineProperty(hostDefs, '__proto__', { enumerable: true, value: { type: 'string' } });
    const hostRoot = { $defs: hostDefs };
    expect(resolveRef('#/$defs/__proto__', hostRoot)).toBeUndefined();
    expect(resolveRef('#/$defs/constructor', hostRoot)).toBeUndefined();
    expect(resolveRef('#/$defs/prototype', hostRoot)).toBeUndefined();

    // isNativeRefSchema skips enum, default, examples
    expect(isNativeRefSchema({ $ref: '#/$defs/A', $defs: { A: { type: 'number' } }, enum: [{ unevaluatedProperties: false }] })).toBe(true);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', $defs: { A: { type: 'number' } }, default: { unevaluatedProperties: false } })).toBe(true);
    expect(isNativeRefSchema({ $ref: '#/$defs/A', $defs: { A: { type: 'number' } }, examples: [{ unevaluatedProperties: false }] })).toBe(true);

    // 'root' in error messages when path === ''
    expect(compileNativeCheck({ type: 'object', properties: { bad: false } })({ bad: 1 }).error.message).toContain("'bad'");
    expect(compileNativeCheck({ const: 1 })(2).error.message).toContain("'root'");
    expect(compileNativeCheck({ enum: [1, 2] })(3).error.message).toContain("'root'");
    expect(compileNativeCheck({ not: { type: 'string' } })('x').error.message).toContain("'root'");
    expect(compileNativeCheck({ anyOf: [{ type: 'string' }] })(1).error.message).toContain("'root'");
    expect(compileNativeCheck({ oneOf: [{ type: 'string' }] })(1).error.message).toContain("'root'");
    expect(compileNativeCheck({ type: 'object', minProperties: 1 })({}).error.message).toContain("'root'");
    expect(compileNativeCheck({ type: 'object', maxProperties: 0 })({ a: 1 }).error.message).toContain("'root'");

    // non-object sub-schema returns ok: true
    expect(compileNativeCheck({ type: 'object', properties: { a: undefined, b: 'str' as any } })({ a: 1, b: 2 }).ok).toBe(true);

    // hasNumericConstraint with NO `type` catches Infinity/NaN for every constraint alone
    expect(compileNativeCheck({ minimum: 0 })(Infinity).ok).toBe(false);
    expect(compileNativeCheck({ maximum: 10 })(Infinity).ok).toBe(false);
    expect(compileNativeCheck({ multipleOf: 2 })(Infinity).ok).toBe(false);
    expect(compileNativeCheck({ exclusiveMinimum: 0 })(Infinity).ok).toBe(false);
    expect(compileNativeCheck({ exclusiveMaximum: 10 })(Infinity).ok).toBe(false);

    // Exact inclusive bounds
    expect(compileNativeCheck({ type: 'number', minimum: 10 })(10).ok).toBe(true);
    expect(compileNativeCheck({ type: 'number', maximum: 20 })(20).ok).toBe(true);
    expect(compileNativeCheck({ type: 'array', maxItems: 2 })([1, 2]).ok).toBe(true);
    expect(compileNativeCheck({ type: 'object', maxProperties: 2 })({ a: 1, b: 2 }).ok).toBe(true);

    // Array prefixItems / items object / items false individually
    expect(compileNativeCheck({ type: 'array', items: { type: 'string' } })([123]).ok).toBe(false);
    expect(compileNativeCheck({ type: 'array', prefixItems: [{ type: 'string' }] })([123]).ok).toBe(false);
    expect(compileNativeCheck({ type: 'array', items: false })([1]).ok).toBe(false);

    // Object propertyNames alone (no additionalProperties: false) & hasKey undefined/inherited
    const pNameOnly = compileNativeCheck({ type: 'object', propertyNames: { minLength: 3 } });
    expect(pNameOnly({ ab: 1 }).ok).toBe(false);
    expect(pNameOnly({ abc: 1 }).ok).toBe(true);
    const optProp = compileNativeCheck({ type: 'object', properties: { a: { type: 'string' } }, required: [] });
    expect(optProp({ a: undefined }).ok).toBe(true);
    expect(optProp(Object.create({ a: 123 })).ok).toBe(true);

    // Exact depth 1000 passes (each hop adds 2: property + $ref), 1002 fails
    const exactRecCheck = compileNativeCheck({ $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } }, $ref: '#/$defs/N' });
    let d1000: any = {};
    for (let i = 0; i < 499; i++) d1000 = { next: d1000 };
    expect(exactRecCheck(d1000).ok).toBe(true);
    expect(exactRecCheck({ next: d1000 }).ok).toBe(false);

    // topRequireAll combinators / value constraint / explicit required:[]
    expect(compileNativeCheck({ properties: { a: { type: 'string' } }, anyOf: [{}] })({}).ok).toBe(true);
    expect(compileNativeCheck({ properties: { a: { type: 'string' } }, enum: [{}] })({}).ok).toBe(true);
    expect(compileNativeCheck({ properties: { a: { type: 'string' } }, required: [] })({}).ok).toBe(true);
    expect(compileNativeCheck(false)('x').error.message).toContain('disallowed');
    expect(compileNativeCheck(true as any)('x')).toEqual({ ok: false, error: { message: 'Invalid schema definition' } });
    const topObj = compileNativeCheck({ type: 'object' });
    expect(topObj(null).error.message).toBe('Invalid JSON object payload');
    expect(topObj('str').error.message).toBe('Invalid JSON object payload');
    expect(topObj([]).error.message).toBe('Invalid JSON object payload');
    expect(topObj({}).ok).toBe(true);
  });

  it('kills remaining non-equivalent mutants in response-projector.ts', () => {
    // isStatusResponseMap non-enumerable markers + Symbol
    for (const marker of ['~standard', '_def', 'type', 'properties', 'anyOf', 'oneOf', 'allOf', '$ref']) {
      const o: any = { 200: { type: 'string' } };
      Object.defineProperty(o, marker, { enumerable: false, value: {} });
      expect(isStatusResponseMap(o)).toBe(false);
    }
    const oParse: any = { 200: { type: 'string' } };
    Object.defineProperty(oParse, 'parse', { enumerable: false, value: () => {} });
    expect(isStatusResponseMap(oParse)).toBe(false);
    expect(isStatusResponseMap({ 200: { type: 'string' }, [Symbol.for('TypeBox.Kind')]: 'Object' })).toBe(false);

    // JIT forbidden keys are NOT copied into output
    const jitProps: Record<string, any> = { ok: { type: 'boolean' }, constructor: { type: 'string' }, prototype: { type: 'string' } };
    Object.defineProperty(jitProps, '__proto__', { enumerable: true, value: { type: 'string' } });
    const jitForb = compileProjector({ type: 'object', properties: jitProps })!;
    const outForb = jitForb({ ok: true, constructor: 'evil', prototype: 'evil' });
    expect(outForb).toEqual({ ok: true });
    expect(Object.hasOwn(outForb, 'constructor')).toBe(false);
    expect(Object.hasOwn(outForb, 'prototype')).toBe(false);

    // Interpreted emitCollectedObject forbidden keys (both single-member and multi-member paths) + undefined omission + inherited prop
    const singleForbProps: Record<string, any> = { a: { type: 'number' }, constructor: { type: 'string' }, prototype: { type: 'string' } };
    Object.defineProperty(singleForbProps, '__proto__', { enumerable: true, value: { type: 'string' } });
    const singleInterp = compileProjector({
      $defs: { S: { type: 'object', properties: singleForbProps } },
      $ref: '#/$defs/S'
    })!;
    const sInput = Object.assign(Object.create({ inherited: 1, a: 99 }), { constructor: 'evil', prototype: 'evil' });
    const sOut = singleInterp(sInput);
    expect(sOut).toEqual({});
    expect(Object.hasOwn(sOut, 'a')).toBe(false);
    expect(Object.hasOwn(sOut, 'constructor')).toBe(false);
    expect(Object.hasOwn(sOut, 'prototype')).toBe(false);
    expect(singleInterp({ a: undefined })).toEqual({});

    const multiInterp = compileProjector({
      allOf: [
        { type: 'object', properties: singleForbProps },
        { type: 'object', patternProperties: { '^x_': { type: 'string' } } }
      ]
    })!;
    const mOut = multiInterp({ a: 1, x_1: 'ok', x_2: undefined, constructor: 'evil', prototype: 'evil', drop: 9 });
    expect(mOut).toEqual({ a: 1, x_1: 'ok' });
    expect(Object.hasOwn(mOut, 'constructor')).toBe(false);
    expect(Object.hasOwn(mOut, 'prototype')).toBe(false);

    // allOf containing invalid oneOf returns val untouched
    const allOfBadOneOf = compileProjector({
      allOf: [
        { type: 'object', properties: { a: { type: 'number' } } },
        {
          oneOf: [
            { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
            { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] }
          ]
        }
      ]
    })!;
    expect(allOfBadOneOf({ a: 1, x: 1, y: 1, keep: 'raw' })).toEqual({ a: 1, x: 1, y: 1, keep: 'raw' });

    // anyOf with 0 matches and WITH properties falls back to schema.properties; WITHOUT properties returns val untouched
    const anyOfWithProps = compileProjector({
      anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }],
      properties: { b: { type: 'number' } }
    })!;
    expect(anyOfWithProps({ b: 2, drop: 9 })).toEqual({ b: 2 });

    const anyOfNoProps = compileProjector({
      anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }]
    })!;
    expect(anyOfNoProps({ b: 2, keep: 9 })).toEqual({ b: 2, keep: 9 });

    // oneOf with 2 exact matches returns val untouched
    const oneOfTwoExact = compileProjector({
      oneOf: [
        { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
        { type: 'object', properties: { b: { type: 'number' } }, required: ['b'] }
      ]
    })!;
    expect(oneOfTwoExact({ a: 1, b: 2, keep: 3 })).toEqual({ a: 1, b: 2, keep: 3 });

    // Array oneOf (0, 1, 2 matches) & anyOf (1 match)
    const arrOneOf = compileProjector({
      oneOf: [
        { type: 'array', items: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false } },
        { type: 'array', items: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'], additionalProperties: false } }
      ]
    })!;
    expect(arrOneOf([{ a: 1, secret: 2 }])).toEqual([{ a: 1, secret: 2 }]);
    expect(arrOneOf([{ a: 1 }])).toEqual([{ a: 1 }]);

    const arrAnyOf = compileProjector({
      anyOf: [
        { type: 'array', items: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
        { type: 'array', items: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }
      ]
    })!;
    expect(arrAnyOf([{ a: 1, drop: 2 }])).toEqual([{ a: 1 }]);

    // Narrowing with open record / patternProperties wildcard / array / nested object
    const openNarrow = compileProjector({
      anyOf: [
        { type: 'object', properties: { tag: { const: 'open' }, data: { type: 'object', properties: { keep: { type: 'number' } }, additionalProperties: true } }, required: ['tag', 'data'], additionalProperties: false },
        { type: 'object', properties: { tag: { const: 'open' }, data: { type: 'object', properties: { keep: { type: 'number' }, other: { type: 'string' } }, required: ['keep', 'other'], additionalProperties: false } }, required: ['tag', 'data'], additionalProperties: false }
      ]
    })!;
    expect(openNarrow({ tag: 'open', data: { keep: 1, other: 'ok', leak: 'drop' }, extra: 9 })).toEqual({ tag: 'open', data: { keep: 1, other: 'ok', leak: 'drop' } });

    const wildPatNarrow = compileProjector({
      anyOf: [
        { type: 'object', patternProperties: { '^.*$': { type: 'number' } } },
        { type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false }
      ]
    })!;
    expect(wildPatNarrow({ a: 1, secret: 'drop' })).toEqual({ a: 1 });

    // oneOf narrowing with exact.length === 1 must NOT strip the other branch
    const oneOfExact1 = compileProjector({
      oneOf: [
        { type: 'object', properties: { k: { const: 1 }, a: { type: 'number' } }, required: ['k', 'a'] },
        { type: 'object', properties: { k: { const: 2 }, b: { type: 'string' } }, required: ['k', 'b'], additionalProperties: false }
      ]
    })!;
    expect(oneOfExact1({ k: 1, a: 10, drop: 99 })).toEqual({ k: 1, a: 10 });

    // additionalProperties: true alone returns val unchanged
    const openOnly = compileProjector({ type: 'object', additionalProperties: true })!;
    expect(openOnly({ a: 1, b: 2 })).toEqual({ a: 1, b: 2 });

    // Schema with $ref + definitions + items array + prefixItems triggers fallback projector and keeps/strips correctly
    const defProj = compileProjector({
      definitions: { P: { type: 'object', properties: { v: { type: 'number' } } } },
      type: 'object',
      properties: { p: { $ref: '#/definitions/P' } }
    })!;
    expect(defProj({ p: { v: 1, s: 2 }, drop: 3 })).toEqual({ p: { v: 1 } });

    const tupleObjProj = compileProjector({
      type: 'array',
      prefixItems: [{ type: 'object', properties: { x: { type: 'number' } } }],
      items: { type: 'object', properties: { y: { type: 'string' } } }
    })!;
    expect(tupleObjProj([{ x: 1, d: 2 }, { y: 'hi', d: 3 }])).toEqual([{ x: 1 }, { y: 'hi' }]);

    // TypeBox-compatible array type: ['array', 'null']
    const nullableArrProj = compileProjector({
      type: 'object',
      properties: { list: { type: ['array', 'null'], items: { type: 'object', properties: { k: { type: 'number' } } } } }
    })!;
    expect(nullableArrProj({ list: [{ k: 1, drop: 2 }] })).toEqual({ list: [{ k: 1 }] });
    expect(nullableArrProj({ list: null })).toEqual({ list: null });
  });

  it('kills round-3 native-schema.ts mutants (nested hasNumericConstraint, year, jsonToken NaN/null, $ref fail, depth 1000)', () => {
    // 1. Nested numeric constraints WITHOUT `type` (lines 401-405)
    for (const constraint of [{ minimum: 0 }, { maximum: 10 }, { multipleOf: 2 }, { exclusiveMinimum: 0 }, { exclusiveMaximum: 10 }]) {
      const c = compileNativeCheck({ type: 'object', properties: { n: constraint } });
      expect(c({ n: Infinity }).ok).toBe(false);
      expect(c({ n: 4 }).ok).toBe(true);
    }
    expect(compileNativeCheck({ type: 'object', properties: { n: {} } })({ n: Infinity }).ok).toBe(true);

    // 2. isValidCalendarDate year mismatch (JS Date.UTC(50,0,1) maps to 1950)
    expect(DEFAULT_FORMATS.date!('0050-01-01')).toBe(false);

    // 3. jsonToken NaN vs null (JSON.stringify(NaN) === 'null')
    expect(compileNativeCheck({ type: 'array', uniqueItems: true })([NaN, null]).ok).toBe(true);

    // 4. isNativeRefSchema nested property unsupported keyword
    expect(isNativeRefSchema({
      $ref: '#/$defs/A',
      $defs: { A: { type: 'object', properties: { x: { unevaluatedProperties: false } } } }
    })).toBe(false);

    // 5. Exact depth 1000 vs 1002
    const exactRec = compileNativeCheck({
      $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' }, leaf: { type: 'object' } } } },
      allOf: [{ $ref: '#/$defs/N' }]
    });
    let chain: any = {};
    for (let i = 0; i < 499; i++) chain = { next: chain };
    expect(exactRec({ ...chain }).ok).toBe(true);
    expect(exactRec({ next: chain }).ok).toBe(false);

    // 5b. Surgical kills for maximum NaN/-Infinity (line 402), Array.isArray mismatch (162), typeof string (161)
    expect(compileNativeCheck({ type: 'object', properties: { n: { maximum: 10 } } })({ n: NaN }).ok).toBe(false);
    expect(compileNativeCheck({ type: 'object', properties: { n: { maximum: 10 } } })({ n: -Infinity }).ok).toBe(false);
    expect(compileNativeCheck({ const: [1, 2] })({ 0: 1, 1: 2 }).ok).toBe(false);
    expect(compileNativeCheck({ const: { 0: 'x' } })('x').ok).toBe(false);

    // 6. Failing $ref with all required sibling keys present (line 348)
    const objRefFail = compileNativeCheck({
      $defs: {
        Num: { type: 'number' },
        Obj: { type: 'object', required: ['x'] }
      },
      type: 'object',
      properties: { n: { $ref: '#/$defs/Num' }, o: { $ref: '#/$defs/Obj' } },
      required: ['n', 'o']
    });
    expect(objRefFail({ n: 'bad', o: { x: 1 } }).ok).toBe(false);
    expect(objRefFail({ n: 1, o: {} }).ok).toBe(false);
    expect(objRefFail({ n: 1, o: { x: 1 } }).ok).toBe(true);

    // 7. Number.isInteger(mul) exactness on large float (1e17 % 3 === 1)
    expect(compileNativeCheck({ type: 'number', multipleOf: 3 })(1e17).ok).toBe(false);

    // 8. jsonDeepEqual Array.isArray mismatch with array-like object
    expect(compileNativeCheck({ const: [1, 2] })({ 0: 1, 1: 2, length: 2 }).ok).toBe(false);

    // 9. Non-object values bypass object-only keyword checks
    const objOnly = compileNativeCheck({ allOf: [{ minProperties: 1 }] });
    expect(objOnly(null).ok).toBe(true);
    expect(objOnly([1]).ok).toBe(true);
    expect(objOnly('str').ok).toBe(true);

    // 10. state.rare && schema.contains !== undefined with non-contains rare keyword
    expect(compileNativeCheck({ if: { type: 'string' }, then: { minLength: 1 } })([]).ok).toBe(true);
  });

  it('kills round-3 response-projector.ts mutants via spied engine, combinators, and narrowing', () => {
    let spyCalls = 0;
    const spyEngine = createProjectorEngine({
      compileSingleSchema: (s, r) => {
        spyCalls++;
        return compileSingleSchema(s, r);
      },
      unwrapSchema
    });
    const checkJit = (schema: any) => {
      spyCalls = 0;
      const fn = spyEngine.compileProjector(schema)!;
      return { fn, calls: spyCalls, isJit: fn.toString().includes('Object.hasOwn') };
    };

    // JIT path checks (spyCalls === 0, isJit === true)
    expect(checkJit({ type: 'object', properties: { a: { type: 'string' } } })).toMatchObject({ calls: 0, isJit: true });
    expect(checkJit({ type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false })).toMatchObject({ calls: 0, isJit: true });
    expect(checkJit({ type: 'array', items: { type: 'object', properties: { a: { type: 'number' } } } })).toMatchObject({ calls: 0, isJit: true });

    // Exact depth 20 (JIT) vs 21 (fallback)
    let d20: any = { type: 'object', properties: { leaf: { type: 'number' } } };
    for (let i = 0; i < 19; i++) d20 = { type: 'object', properties: { n: d20 } };
    expect(checkJit(d20).calls).toBe(0);
    expect(checkJit({ type: 'object', properties: { n: d20 } }).calls).toBe(1);

    // Interpreted fallback without schemaNeedsFallbackProjector (spyCalls === 0, isJit === false)
    expect(checkJit({ type: 'array', items: { type: 'array', items: { type: 'object', properties: { a: { type: 'number' } } } } })).toMatchObject({ calls: 0, isJit: false });
    expect(checkJit({ type: 'array', items: { type: 'string' } })).toMatchObject({ calls: 0, isJit: false });
    expect(checkJit({ type: 'object' })).toMatchObject({ calls: 0, isJit: false });
    expect(spyEngine.compileProjector('not-an-object' as any)).toBeNull();

    // Every schemaNeedsFallbackProjector / hasRefOrDefs trigger sets spyCalls === 1
    const fallbackTriggers: any[] = [
      { $defs: { A: { type: 'number' } }, $ref: '#/$defs/A' },
      { $defs: { A: { type: 'number' } }, type: 'object', properties: { a: { type: 'number' } } },
      { definitions: { A: { type: 'number' } }, type: 'object', properties: { a: { type: 'number' } } },
      { type: 'object', properties: { x: { $ref: '#/$defs/A' } }, $defs: { A: { type: 'number' } } },
      { type: 'array', items: { $ref: '#/$defs/A' }, $defs: { A: { type: 'number' } } },
      { anyOf: [{ type: 'string' }] },
      { oneOf: [{ type: 'string' }] },
      { allOf: [{ type: 'object', properties: { a: { type: 'number' } } }] },
      { type: 'object', properties: { a: { type: 'number' } }, additionalProperties: { type: 'string' } },
      { type: 'object', patternProperties: { '^a': { type: 'string' } } },
      { type: 'array', items: [{ type: 'object', properties: { a: { type: 'number' } } }] },
      { type: 'array', prefixItems: [{ type: 'object', properties: { a: { type: 'number' } } }] },
      { type: 'array', items: { type: 'object', properties: { a: { type: 'number' } } }, properties: { extra: { type: 'string' } } },
      { type: 'array', items: { type: 'object', patternProperties: { '^a': { type: 'string' } } } },
      { type: 'object', properties: { nested: { type: 'object', patternProperties: { '^a': { type: 'string' } } } } }
    ];
    for (const trig of fallbackTriggers) {
      expect(checkJit(trig).calls).toBe(1);
    }

    // Cyclic schema triggers fallback via seen.has(schema)
    const cyc: any = { type: 'object', properties: {} };
    cyc.properties.self = cyc;
    spyCalls = 0;
    expect(() => spyEngine.compileProjector(cyc)).not.toThrow();
    expect(spyCalls).toBe(1);

    // Non-matching patternProperties & named prop NOT intersected with additionalProperties schema
    const fieldMergeProj = compileProjector({
      allOf: [
        { type: 'object', properties: { id: { type: 'number' } } },
        { type: 'object', patternProperties: { '^p_': { type: 'object', properties: { x: { type: 'number' } } } }, additionalProperties: { type: 'object', properties: { r: { type: 'string' } } } }
      ]
    })!;
    expect(fieldMergeProj({ id: 1, p_1: { x: 2, drop: 3 }, u_1: { r: 'ok', drop: 4 } })).toEqual({
      id: 1,
      p_1: { x: 2 },
      u_1: { r: 'ok' }
    });

    // allOf containing $ref, invalid oneOf inside anyOf, invalid oneOf followed by another member, empty oneOf/anyOf
    const allOfRef = compileProjector({
      $defs: { Base: { type: 'object', properties: { id: { type: 'number' } } } },
      allOf: [{ $ref: '#/$defs/Base' }, { type: 'object', properties: { name: { type: 'string' } } }]
    })!;
    expect(allOfRef({ id: 1, name: 'a', drop: 2 })).toEqual({ id: 1, name: 'a' });

    const allOfAnyBadOne = compileProjector({
      allOf: [
        {
          anyOf: [
            {
              oneOf: [
                { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
                { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] }
              ]
            }
          ]
        },
        { type: 'object', properties: { z: { type: 'number' } } }
      ]
    })!;
    expect(allOfAnyBadOne({ x: 1, y: 2, z: 3, keep: 4 })).toEqual({ z: 3 });

    const emptyComb = compileProjector({ type: 'object', properties: { a: { type: 'number' } }, oneOf: [], anyOf: [] })!;
    expect(emptyComb({ a: 1, drop: 2 })).toEqual({ a: 1 });

    // Array collectItemSchemas through $ref, oneOf (1 vs 2 matches)
    const arrRefProj = compileProjector({
      $defs: { List: { type: 'array', items: { type: 'object', properties: { v: { type: 'number' } } } } },
      allOf: [{ $ref: '#/$defs/List' }]
    })!;
    expect(arrRefProj([{ v: 1, drop: 2 }])).toEqual([{ v: 1 }]);

    const arrOneOfPlain = compileProjector({
      oneOf: [
        { type: 'array', items: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] } },
        { type: 'array', items: { type: 'object', properties: { b: { type: 'string' } }, required: ['b'] } }
      ]
    })!;
    expect(arrOneOfPlain([{ a: 1, drop: 2 }])).toEqual([{ a: 1 }]);
    expect(arrOneOfPlain([{ a: 1, b: 'x', keep: 3 }])).toEqual([{ a: 1, b: 'x', keep: 3 }]);

    // hasStrictObjectSchema via $ref and allOf, and hasStrictInside via cyclic $ref & patternProperties
    const strictRefProj = compileProjector({
      $defs: { S: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false } },
      anyOf: [{ $ref: '#/$defs/S' }, { type: 'object', properties: { b: { type: 'string' } }, required: ['b'], additionalProperties: false }]
    })!;
    expect(strictRefProj({ a: 1, drop: 2 })).toEqual({ a: 1 });

    const strictAllOfProj = compileProjector({
      anyOf: [
        { allOf: [{ type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false }] },
        { type: 'object', properties: { b: { type: 'string' } }, required: ['b'], additionalProperties: false }
      ]
    })!;
    expect(strictAllOfProj({ a: 1, drop: 2 })).toEqual({ a: 1 });

    const strictPatInside = compileProjector({
      anyOf: [
        { type: 'object', properties: { inner: { type: 'object', patternProperties: { '^k_': { type: 'number' } }, additionalProperties: false } }, required: ['inner'] },
        { type: 'object', properties: { other: { type: 'string' } }, required: ['other'], additionalProperties: false }
      ]
    })!;
    expect(strictPatInside({ inner: { k_1: 1, drop: 2 } })).toEqual({ inner: { k_1: 1 } });

    // pickNarrowed line 421: anyOf (NOT oneOf!) with two strict branches whose combined fields fail both
    const anyOfDisjoint = compileProjector({
      anyOf: [
        { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a'], additionalProperties: false },
        { type: 'object', properties: { a: { type: 'number' }, c: { type: 'string' } }, required: ['a'], additionalProperties: false }
      ]
    })!;
    expect(anyOfDisjoint({ a: 1, b: 2, c: 'x' })).toEqual({ a: 1, b: 2 });

    // withoutUnnamed array items narrowing & acceptsUnnamed const/enum/false/true/primitive branches
    const arrNarrow = compileProjector({
      anyOf: [
        { type: 'object', properties: { tag: { const: 'x' }, list: { type: 'array', items: { type: 'object', additionalProperties: true } } }, required: ['tag', 'list'], additionalProperties: false },
        { type: 'object', properties: { tag: { const: 'x' }, list: { type: 'array', items: { type: 'object', properties: { keep: { type: 'number' } }, additionalProperties: false } } }, required: ['tag', 'list'], additionalProperties: false }
      ]
    })!;
    expect(arrNarrow({ tag: 'x', list: [{ keep: 1, drop: 2 }] })).toEqual({ tag: 'x', list: [{ keep: 1, drop: 2 }] });

    const acceptsEdgeProj = compileProjector({
      anyOf: [
        false,
        { const: 1 },
        { enum: ['x'] },
        { const: { a: 1 } },
        { enum: [{ b: 2 }] },
        { type: 'object', properties: { k: { type: 'number' } }, required: ['k'], additionalProperties: false }
      ]
    })!;
    expect(acceptsEdgeProj({ k: 1, drop: 2 })).toEqual({ k: 1 });
    expect(acceptsEdgeProj({ a: 1 })).toEqual({ a: 1 });
    expect(acceptsEdgeProj({ b: 2 })).toEqual({ b: 2 });

    // MAX_PROJECT_DEPTH exact boundary: 256 passes, 257 throws RangeError
    const recP = compileProjector({ $defs: { N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } }, $ref: '#/$defs/N' })!;
    let p256: any = {};
    for (let i = 0; i < 127; i++) p256 = { next: p256 };
    expect(() => recP(p256)).not.toThrow();
    expect(() => recP({ next: p256 })).toThrow(RangeError);
  });

  it('kills round-4 surgical mutants in response-projector.ts', () => {
    // 1. hasRefOrDefs lines 142, 149, 151 (without root $defs)
    let stubSpy = 0;
    const stubEng = createProjectorEngine({
      compileSingleSchema: () => {
        stubSpy++;
        return () => ({ ok: true });
      },
      unwrapSchema
    });
    stubSpy = 0;
    stubEng.compileProjector({ $ref: '#/$defs/A' });
    expect(stubSpy).toBe(1);
    stubSpy = 0;
    stubEng.compileProjector({ type: 'object', properties: { x: { $ref: '#/$defs/A' } } });
    expect(stubSpy).toBe(1);

    // 2. acceptsUnnamed & withoutUnnamed stripped-guess narrowing (topExtra forces exact = [])
    const makeGuessProj = (metaTarget: any, defs?: Record<string, any>) => compileProjector({
      ...(defs ? { $defs: defs } : {}),
      anyOf: [
        { type: 'object', properties: { tag: { const: 'a' }, meta: metaTarget }, required: ['tag', 'meta'], additionalProperties: false },
        { type: 'object', properties: { tag: { const: 'a' }, meta: { type: 'object', properties: { pub: { type: 'number' } }, required: ['pub'], additionalProperties: false } }, required: ['tag', 'meta'], additionalProperties: false }
      ]
    })!;
    const guessInput = { tag: 'a', meta: { pub: 1, leak: 'SECRET' }, topExtra: 9 };
    const targets: Array<[any, Record<string, any>?]> = [
      [{ type: 'object' }],
      [{ patternProperties: { '^.*$': {} } }],
      [{ const: { pub: 1, leak: 'SECRET' } }],
      [{ enum: [{ pub: 1, leak: 'SECRET' }] }],
      [true],
      [{ $ref: '#/$defs/OpenMeta' }, { OpenMeta: { type: 'object' } }]
    ];
    for (const [t, defs] of targets) {
      expect(makeGuessProj(t, defs)(guessInput)).toEqual({ tag: 'a', meta: { pub: 1 } });
    }
    expect(makeGuessProj({ type: 'object', properties: { pub: { type: 'number' } }, additionalProperties: true })(guessInput)).toEqual({
      tag: 'a',
      meta: { pub: 1, leak: 'SECRET' }
    });
    // Non-unnamed branches
    expect(makeGuessProj({ const: 'ok' })({ tag: 'a', meta: 'ok', topExtra: 9 })).toEqual({ tag: 'a', meta: 'ok' });
    expect(makeGuessProj(false)({ tag: 'a', meta: { pub: 1 }, topExtra: 9 })).toEqual({ tag: 'a', meta: { pub: 1 } });
    expect(makeGuessProj({ type: 'string' })({ tag: 'a', meta: 'hi', topExtra: 9 })).toEqual({ tag: 'a', meta: 'hi' });

    // Array narrowing in withoutUnnamed (lines 328, 334)
    const arrGuessProj = compileProjector({
      anyOf: [
        { type: 'object', properties: { tag: { const: 'a' }, list: { type: 'array', prefixItems: [{ type: 'object', additionalProperties: true }], items: { type: 'object', additionalProperties: true } } }, required: ['tag', 'list'], additionalProperties: false },
        { type: 'object', properties: { tag: { const: 'a' }, list: { type: 'array', prefixItems: [{ type: 'object', properties: { pub: { type: 'number' } }, required: ['pub'], additionalProperties: false }], items: { type: 'object', properties: { pub: { type: 'number' } }, required: ['pub'], additionalProperties: false } } }, required: ['tag', 'list'], additionalProperties: false }
      ]
    })!;
    expect(arrGuessProj({ tag: 'a', list: [{ pub: 1, leak: 'S1' }, { pub: 2, leak: 'S2' }], topExtra: 9 })).toEqual({
      tag: 'a',
      list: [{ pub: 1 }, { pub: 2 }]
    });

    // 3. hasStrictObjectSchema line 228 ($ref to strict branch in oneOf)
    const oneOfStrictRef = compileProjector({
      $defs: { StrictB: { type: 'object', properties: { b: { type: 'number' } }, required: ['b'], additionalProperties: false } },
      oneOf: [
        { type: 'object', properties: { a: { type: 'number' } }, required: ['a'], additionalProperties: false },
        { $ref: '#/$defs/StrictB' }
      ]
    })!;
    expect(oneOfStrictRef({ a: 1, b: 1, drop: 2 })).toEqual({ a: 1, b: 1, drop: 2 });

    // 4. hasStrictInside lines 246 ($ref to nested strict) & 247 (additionalProperties: false without properties)
    const insideRef = compileProjector({
      $defs: { StrictInner: { type: 'object', properties: { pub: { type: 'number' } }, required: ['pub'], additionalProperties: false } },
      anyOf: [
        { type: 'object', properties: { inner: { $ref: '#/$defs/StrictInner' } }, required: ['inner'] },
        { type: 'object', properties: { other: { type: 'string' } }, required: ['other'], additionalProperties: false }
      ]
    })!;
    expect(insideRef({ inner: { pub: 1, priv: 2 } })).toEqual({ inner: { pub: 1 } });

    const insideEmptyStrict = compileProjector({
      oneOf: [
        { type: 'object', properties: { inner: { type: 'object', additionalProperties: false } }, required: ['inner'] },
        { type: 'object', properties: { inner: { type: 'object', properties: { pub: { type: 'number' } }, required: ['pub'], additionalProperties: false } }, required: ['inner'] }
      ]
    })!;
    expect(insideEmptyStrict({ inner: { pub: 1, priv: 2 } })).toEqual({ inner: { pub: 1 } });

    // 5. isValidFor line 266 (branch === true)
    const oneOfTrue = compileProjector({
      oneOf: [true, { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] }]
    })!;
    expect(oneOfTrue({ a: 1, drop: 2 })).toEqual({ a: 1, drop: 2 });

    // 6. fieldOf lines 476 (named prop not intersected with rest) & 480 (matching pattern not intersected with rest)
    const namedVsRest = compileProjector({
      allOf: [
        { type: 'object', properties: { obj: { type: 'object', properties: { a: { type: 'number' } } } } },
        { type: 'object', additionalProperties: { type: 'object', properties: { b: { type: 'string' } } } }
      ]
    })!;
    expect(namedVsRest({ obj: { a: 1, b: 'drop' } })).toEqual({ obj: { a: 1 } });

    const patVsRest = compileProjector({
      type: 'object',
      patternProperties: { '^p_': { type: 'object', properties: { x: { type: 'number' } } } },
      additionalProperties: { type: 'object', properties: { r: { type: 'string' } } }
    })!;
    expect(patVsRest({ p_1: { x: 2, r: 'drop' } })).toEqual({ p_1: { x: 2 } });

    // 7. emitCollectedObject line 530 (inherited prop ignored in multi-member path)
    const multiOwn = compileProjector({
      allOf: [
        { type: 'object', properties: { a: { type: 'number' } } },
        { type: 'object', patternProperties: { '^x_': { type: 'string' } } }
      ]
    })!;
    expect(multiOwn(Object.assign(Object.create({ a: 99 }), { x_1: 'ok' }))).toEqual({ x_1: 'ok' });

    // 8. MAX_PROJECT_DEPTH line 178 exact boundary with $ref wrapper alias (256 passes, 258 throws)
    const wrapP = compileProjector({
      $defs: { Wrap: { $ref: '#/$defs/N' }, N: { type: 'object', properties: { next: { $ref: '#/$defs/N' } } } },
      $ref: '#/$defs/Wrap'
    })!;
    let w256: any = {};
    for (let i = 0; i < 127; i++) w256 = { next: w256 };
    expect(() => wrapP(w256)).not.toThrow();
    expect(() => wrapP({ next: w256 })).toThrow(RangeError);
  });
});
