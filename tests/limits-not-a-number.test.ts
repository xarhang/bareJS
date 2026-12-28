import { describe, expect, it } from 'bun:test';
import { createHmac } from 'node:crypto';
import { BareJS, Type, circuitBreaker, compress, etag, idempotency, revokeToken } from '../src/index';
import { BareEdge, idempotency as edgeIdempotency, revokeToken as edgeRevokeToken } from '../src/edge';
import { createAgent } from '../src/utils/agent';
import { devtools } from '../src/utils/devtools';
import { mcp } from '../src/utils/mcp';
import { createMemory, memoryDriver } from '../src/utils/memory';
import { metrics } from '../src/utils/metrics';
import { verifyWebhook } from '../src/utils/webhooks';
import { defineWorkflow } from '../src/utils/workflow';

// `Number(process.env.UNSET)` is NaN. Every comparison with it is false, so a limit of NaN would let everything through.
const SECRET = 's'.repeat(32);
const refused = (name: string) => new RegExp(`"${name}" is not a number`);
const words: any[] = [NaN, 'x'];

describe('a limit that is not a number is refused', () => {
  const setups: Array<[string, string, (limit: any) => unknown]> = [
    ['verifyWebhook()', 'toleranceSec', (n) => verifyWebhook({ secret: SECRET, toleranceSec: n })],
    ['verifyWebhook()', 'maxBytes', (n) => verifyWebhook({ secret: SECRET, maxBytes: n })],
    ['mcp()', 'maxBodyBytes', (n) => mcp({ maxBodyBytes: n })],
    ['mcp()', 'maxDepth', (n) => mcp({ maxDepth: n })],
    ['mcp()', 'maxTools', (n) => mcp({ maxTools: n })],
    ['listen()', 'maxRequestBodySize', (n) => new BareJS().listen(0, '127.0.0.1', false, { maxRequestBodySize: n })],
    ['listen()', 'wsMaxPayloadLength', (n) => new BareJS().listen(0, '127.0.0.1', false, { wsMaxPayloadLength: n })],
    ['a route', 'maxBodySize', (n) => new BareJS().post('/', { body: Type.Object({}), maxBodySize: n }, () => 'x')],
    ['rpc()', 'maxBatchSize', (n) => new BareJS().rpc('/rpc', {}, { maxBatchSize: n })],
    ['circuitBreaker()', 'failureThreshold', (n) => circuitBreaker({ failureThreshold: n })],
    ['circuitBreaker()', 'resetTimeoutMs', (n) => circuitBreaker({ resetTimeoutMs: n })],
    ['etag()', 'maxSize', (n) => etag({ maxSize: n })],
    ['compress()', 'maxSize', (n) => compress({ maxSize: n })],
    ['idempotency()', 'ttlMs', (n) => idempotency({ ttlMs: n })],
    ['idempotency()', 'maxSize', (n) => idempotency({ maxSize: n })],
    ['idempotency() on edge', 'maxSize', (n) => edgeIdempotency({ maxSize: n })],
    ['defineWorkflow()', 'lockTtlMs', (n) => defineWorkflow('w', () => 1, { lockTtlMs: n })],
    ['memoryDriver()', 'maxRecordsPerScope', (n) => memoryDriver({ maxRecordsPerScope: n })],
    ['createMemory()', 'maxContentLength', (n) => createMemory({ maxContentLength: n })],
    ['metrics()', 'maxRoutes', (n) => metrics({ maxRoutes: n })],
    ['devtools()', 'maxEntries', (n) => devtools({ maxEntries: n })],
    ['createAgent()', 'maxToolCallsPerStep', (n) => createAgent({ model: {}, tools: [], maxToolCallsPerStep: n } as any)],
    ['revokeToken()', 'ttlMs', (n) => revokeToken('jti', n)],
    ['revokeToken() on edge', 'ttlMs', (n) => edgeRevokeToken('jti', n)]
  ];
  for (const [where, name, make] of setups) {
    it(`${where} ${name}`, () => {
      for (const word of words) expect(() => make(word)).toThrow(refused(name));
    });
  }
});

describe('a body reader with a limit that is not a number', () => {
  const app = new BareJS();
  const seen: string[] = [];
  const kept = (run: (ctx: any, limit: any) => Promise<unknown>) => async (ctx: any) => {
    seen.length = 0;
    for (const word of words) {
      try {
        await run(ctx, word);
        seen.push('read');
      } catch (err: any) {
        seen.push(err.message);
      }
    }
    return 'done';
  };
  const readers: Array<[string, string, (ctx: any, limit: any) => Promise<unknown>]> = [
    ['json', 'ctx.jsonBody(): "maxBytes"', async (ctx, n) => ctx.jsonBody(n)],
    ['bytes', 'ctx.rawBytes(): "maxBytes"', async (ctx, n) => ctx.rawBytes(n)],
    ['text', 'ctx.rawBytes(): "maxBytes"', async (ctx, n) => ctx.rawText(n)],
    ['upload', 'ctx.upload(): "maxFileSize"', async (ctx, n) => ctx.upload({ maxFileSize: n })],
    ['files', 'ctx.upload(): "maxFiles"', async (ctx, n) => ctx.upload({ maxFiles: n })],
    ['stream', 'ctx.uploadStream(): "maxFieldSize"', async (ctx, n) => { for await (const _ of ctx.uploadStream({ maxFieldSize: n })) { /* reads all */ } }]
  ];
  for (const [path, , run] of readers) app.post(`/${path}`, kept(run));
  const edge = new BareEdge();
  edge.post('/json', async (ctx: any) => { await kept(readers[0]![2])(ctx); return ctx.text('done'); });

  for (const [path, message] of readers) {
    it(`${path}: throws before it reads`, async () => {
      const res = await app.fetch(new Request(`http://a.test/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
      expect(res.status).toBe(200);
      expect(seen).toEqual([`${message} is not a number`, `${message} is not a number`]);
    });
  }
  it('json on edge: throws before it reads', async () => {
    await edge.fetch(new Request('http://a.test/json', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }));
    expect(seen).toEqual(['ctx.jsonBody(): "maxBytes" is not a number', 'ctx.jsonBody(): "maxBytes" is not a number']);
  });

  it('over a real server too', async () => {
    const server: any = await app.listen(0, '127.0.0.1', false);
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/json`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(res.status).toBe(200);
      expect(seen[0]).toBe('ctx.jsonBody(): "maxBytes" is not a number');
    } finally {
      await app.stop(true);
    }
  });
});

it('limits that are numbers keep working, Infinity and digits in a string too', async () => {
  const app = new BareJS();
  app.post('/any', async (ctx: any) => ({ n: (await ctx.jsonBody(Infinity)).length }));
  app.post('/few', async (ctx: any) => ({ n: (await ctx.jsonBody('10' as any)).length }));
  app.post('/hook', verifyWebhook({ secret: SECRET, toleranceSec: '300' as any }), () => 'ok');
  const send = (path: string, body: string, headers: Record<string, string> = {}) =>
    app.fetch(new Request(`http://a.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body }));
  expect((await send('/any', JSON.stringify('x'.repeat(2_000_000)))).status).toBe(200);
  expect((await send('/few', '"1234567"')).status).toBe(200);
  expect((await send('/few', '"12345678901"')).status).toBe(413);
  const signed = (at: number) => ({ 'x-bare-signature': `t=${at},v1=${createHmac('sha256', SECRET).update(`${at}.{}`).digest('hex')}` });
  const now = Math.floor(Date.now() / 1000);
  expect((await send('/hook', '{}', signed(now))).status).toBe(200);
  expect((await send('/hook', '{}', signed(now - 31_536_000))).status).toBe(401);
});
