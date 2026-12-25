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
