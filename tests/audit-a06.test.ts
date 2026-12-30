import { describe, expect, test } from 'bun:test';
import { Type } from '@sinclair/typebox';
import { BareJS, bareTransformer } from '../src/index';
import { compileSingleSchema, createResponseFilter } from '../src/security/validators';

const accepts = (schema: any, val: any): boolean => (compileSingleSchema(schema)(val) as any).ok;
const Node = Type.Recursive((This) => Type.Object({ id: Type.Number(), kids: Type.Array(This) }));
const tree = (depth: number): any => ({ id: depth, secret: 1, kids: depth ? [tree(depth - 1)] : [] });

describe('response stripping does not fail open', () => {
  const strips = (name: string, schema: any, val: any, expected: any) =>
    test(name, () => expect(createResponseFilter(schema)(val)).toEqual(expected));

  test('deep recursive data', () => {
    const filter = createResponseFilter(Node);
    expect(JSON.stringify(filter(tree(60)))).not.toContain('secret');
    const tooDeep = filter(tree(500));
    expect(tooDeep).toBeInstanceOf(Response);
    expect(tooDeep.status).toBe(500);
  });
  strips('recursive union with mixed branches',
    Type.Recursive((This) => Type.Union([
      Type.Object({ k: Type.Literal('text') }),
      Type.Object({ k: Type.Literal('group'), kids: Type.Array(This) })
    ])),
    { k: 'group', secret: 1, kids: [{ k: 'text', secret: 1 }] },
    { k: 'group', kids: [{ k: 'text' }] });
  strips('recursive union that needs TypeBox for a branch',
    Type.Recursive((This) => Type.Union([
      Type.Object({ at: Type.Date() }),
      Type.Object({ kids: Type.Array(This) })
    ])),
    { secret: 1, kids: [{ at: new Date(0), secret: 1 }] },
    { kids: [{ at: new Date(0) }] });
  strips('oneOf where a strict branch also matches once stripped',
    {
      type: 'object',
      oneOf: [
        { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        { type: 'object', properties: { id: { type: 'string' }, email: { type: 'string' } }, required: ['id', 'email'] }
      ]
    },
    { id: '1', email: 'e', secret: 1 },
    { id: '1', email: 'e' });
  strips('union branch without `required`',
    { type: 'object', properties: { u: { anyOf: [{ type: 'object', properties: { id: { type: 'number' } } }, { type: 'null' }] } } },
    { u: { secret: 1 } },
    { u: {} });
  strips('nullable arrays declared twice',
    Type.Intersect([
      Type.Object({ l: Type.Union([Type.Array(Type.Object({ id: Type.Number() })), Type.Null()]) }),
      Type.Object({ l: Type.Union([Type.Array(Type.Object({ id: Type.Number() })), Type.Null()]) })
    ]),
    { l: [{ id: 1, secret: 1 }] },
    { l: [{ id: 1 }] });
  strips('prefixItems',
    { type: 'array', prefixItems: [{ type: 'object', properties: { id: { type: 'number' } } }] },
    [{ id: 1, secret: 1 }],
    [{ id: 1 }]);
  strips('prefixItems and the items after them',
    { type: 'array', prefixItems: [{ type: 'object', properties: { id: {} } }], items: { type: 'object', properties: { n: {} } } },
    [{ id: 1, secret: 1 }, { n: 1, secret: 1 }],
    [{ id: 1 }, { n: 1 }]);

  test('nested strict unions are not projected twice per level', () => {
    const Tree = Type.Recursive((This) => Type.Union([
      Type.Object({ k: Type.Literal('t') }, { additionalProperties: false }),
      Type.Object({ k: Type.Literal('g'), kids: Type.Array(This) }, { additionalProperties: false })
    ]));
    let val: any = { k: 't', _id: 1 };
    for (let i = 0; i < 12; i++) val = { k: 'g', _id: 1, kids: [val] };
    val = { k: 'g', kids: Array(30).fill(val) };
    const start = performance.now();
    expect(JSON.stringify(createResponseFilter(Tree)(val))).not.toContain('_id');
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

test('stripUnknown strips deeply nested request data or refuses it', async () => {
  const app = new BareJS();
  app.post('/x', { body: Node, stripUnknown: true }, (ctx: any) => ctx.body);
  const send = (depth: number) => app.fetch(new Request('http://localhost/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(tree(depth))
  }));
  const ok = await send(60);
  expect(ok.status).toBe(200);
  expect(await ok.text()).not.toContain('secret');
  expect((await send(500)).status).toBe(400);
});

test('nested unions do not check a large body once per level', () => {
  const Tree = Type.Recursive((This) => Type.Union([
    Type.Object({ v: Type.Array(Type.Number()) }),
    Type.Object({ kids: Type.Array(This), a: Type.Optional(Type.String()) }),
    Type.Object({ kids: Type.Array(This), b: Type.Optional(Type.String()) })
  ]));
  let val: any = { v: Array(300_000).fill(1) };
  for (let i = 0; i < 50; i++) val = { kids: [val] };
  const start = performance.now();
  expect(createResponseFilter(Tree)(val)).toEqual(val);
  expect(performance.now() - start).toBeLessThan(2500);
});

describe('native JSON Schema checks', () => {
  const cases: Array<[string, any, any, any]> = [
    ['$ref', { type: 'object', properties: { u: { $ref: '#/$defs/U' } }, $defs: { U: { type: 'string' } } }, { u: 'x' }, { u: { a: 1 } }],
    ['prefixItems alone', { type: 'array', prefixItems: [{ type: 'string' }] }, ['a'], [5]],
    ['prefixItems', { type: 'array', prefixItems: [{ type: 'string' }], items: { type: 'number' } }, ['a', 1], ['a', 'b']],
    ['additionalItems', { type: 'array', items: [{ type: 'string' }], additionalItems: false }, ['a'], ['a', 'b']],
    ['contains', { type: 'array', contains: { type: 'string' }, maxContains: 1 }, [1, 'a'], ['a', 'b']],
    ['contains without a match', { type: 'array', contains: { type: 'string' } }, [1, 'a'], [1]],
    ['propertyNames', { type: 'object', propertyNames: { pattern: '^a' } }, { ab: 1 }, { b: 1 }],
    ['if / then / else', { type: 'object', if: { required: ['a'] }, then: { required: ['b'] }, else: { required: ['c'] } }, { a: 1, b: 1 }, { a: 1 }],
    ['dependentSchemas', { type: 'object', dependentSchemas: { a: { required: ['b'] } } }, { b: 1 }, { a: 1 }],
    ['draft-04 exclusiveMinimum', { type: 'number', minimum: 0, exclusiveMinimum: true }, 1, 0],
    ['uniqueItems', { type: 'array', uniqueItems: true }, [{ a: 1, b: [2] }, { a: 1 }, '1', 1], [{ a: 1, b: [2] }, { b: [2], a: 1 }]]
  ];
  for (const [name, schema, good, bad] of cases) {
    test(name, () => {
      expect(accepts(schema, good)).toBe(true);
      expect(accepts(schema, bad)).toBe(false);
    });
  }

  test('a rule that cannot be enforced fails at startup', () => {
    expect(() => compileSingleSchema({ type: 'object', properties: { u: { $ref: 'Missing' } } })).toThrow('cannot be resolved');
    expect(() => compileSingleSchema({ type: 'object', unevaluatedProperties: false })).toThrow('not supported');
    expect(() => compileSingleSchema({ type: 'string', pattern: '([' })).toThrow();
  });

  test('too deep data is refused, also inside `not`', () => {
    const deep = JSON.parse('{"n":'.repeat(5000) + '{}' + '}'.repeat(5000));
    const N = { type: 'object', properties: { n: { $ref: '#/$defs/N' } } };
    expect(accepts({ type: 'object', required: [], properties: { n: { $ref: '#/$defs/N' } }, $defs: { N } }, deep)).toBe(false);
    expect(accepts({ type: 'object', not: { $ref: '#/$defs/N' }, $defs: { N } }, deep)).toBe(false);
  });

  test('uniqueItems takes linear time', () => {
    const val = Array.from({ length: 30_000 }, (_, i) => ({ a: i }));
    const start = performance.now();
    expect(accepts({ type: 'array', uniqueItems: true }, val)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

test('bareTransformer refuses a RegExp whose bounded quantifiers backtrack too much', () => {
  const revive = (source: string) => bareTransformer.deserialize({ $bare: 'regexp', v: [source, ''] });
  expect(revive('^a{0,99}aa{0,99}aa{0,99}aa{0,99}aa{0,99}b$')).not.toBeInstanceOf(RegExp);
  // Two open repeats leave less room for others, in any order
  for (const source of ['[a]{0,99}aa?(a)*aa?(a)*$', 'a*ba{0,24}ba*$', 'a*ba*ba{0,99}$']) expect([source, revive(source) instanceof RegExp]).toEqual([source, false]);
  for (const source of ['^https?://[^/]+/.*\\.[a-z]{2,8}$', '^a{0,99}ba*$', '^[a-z]+@[a-z]+\\.[a-z]{2,10}$']) expect([source, revive(source) instanceof RegExp]).toEqual([source, true]);
  expect(revive('^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$')).toBeInstanceOf(RegExp);
});
