import { expect, test } from 'bun:test';
import { BareJS, Type } from '../src/index';

const send = async (response: any, value: any): Promise<any> => {
  const app = new BareJS().get('/', { response }, () => value);
  return (await app.fetch(new Request('http://localhost/'))).json();
};

test('a record in two members of an intersection keeps the fields of both and drops the rest', async () => {
  const response = Type.Object({
    users: Type.Intersect([
      Type.Record(Type.String(), Type.Object({ name: Type.String() })),
      Type.Record(Type.String(), Type.Object({ age: Type.Integer() }))
    ])
  });
  expect(await send(response, { users: { a: { name: 'A', age: 3, password: 'x' } }, secret: 1 })).toEqual({ users: { a: { name: 'A', age: 3 } } });
});

test('every pattern that matches a name applies', async () => {
  const field = (name: string) => ({ type: 'object', properties: { [name]: { type: 'string' } } });
  const response = { type: 'object', patternProperties: { '^a': field('x'), 'b$': field('y') } };
  expect(await send(response, { ab: { x: '1', y: '2', z: '3' }, a: { x: '1', y: '2' }, c: { x: '1' } })).toEqual({ ab: { x: '1', y: '2' }, a: { x: '1' } });
});

test('a union branch with a strict object further down is found, so a branch with any() does not keep its extra fields', async () => {
  const strict = (properties: any) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
  const open = (properties: any) => ({ type: 'object', properties, required: Object.keys(properties) });
  const info = open({ info: strict({ a: { type: 'boolean' } }) });
  for (const q of [info, { anyOf: [info] }, { anyOf: [{ anyOf: [info] }] }]) {
    const response = { anyOf: [strict({ q: {} }), open({ q })] };
    expect(await send(response, { q: { info: { a: true, hash: 1 }, hash: 2 }, hash: 3 })).toEqual({ q: { info: { a: true } } });
  }
});

test('a name that a pattern of one member matches keeps the fields that `additionalProperties` of another member gives it', async () => {
  const field = (name: string) => ({ type: 'object', properties: { [name]: { type: 'string' } } });
  const pattern = { type: 'object', patternProperties: { '^[0-9]': field('a') } };
  const rest = { type: 'object', properties: { own: field('o') }, additionalProperties: field('b') };
  const value = { 7: { a: '1', b: '2', secret: '3' }, x: { a: '1', b: '2' }, own: { o: '1', b: '2' } };
  const expected = { 7: { a: '1', b: '2' }, x: { b: '2' }, own: { o: '1' } };
  for (const allOf of [[pattern, rest], [rest, pattern]]) expect(await send({ allOf }, value)).toEqual(expected);
});

test('`additionalProperties: true` beside a list of fields does not let other fields out', async () => {
  const response = { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: true };
  expect(await send(response, { a: '1', secret: '2' })).toEqual({ a: '1' });
});

test('a member that names a field decides on it, and records or patterns of other members do not take fields away', async () => {
  const value = { kids: { a: 1 } };
  const record = { type: 'object', additionalProperties: { type: 'object', properties: {} } };
  const pattern = { type: 'object', patternProperties: { '^(.*)$': { type: 'object', properties: {} } } };
  for (const kids of [{ enum: [{ a: 1 }, [1]] }, { type: 'object', propertyNames: { pattern: '^a' } }, { type: 'object', properties: { a: { type: 'integer' } } }]) {
    const named = { type: 'object', properties: { kids } };
    for (const other of [record, pattern]) {
      for (const list of [[named, other], [other, named]]) {
        expect(await send({ type: 'array', items: { anyOf: list } }, [value])).toEqual([value]);
        expect(await send({ allOf: list }, value)).toEqual(value);
      }
    }
  }
});
