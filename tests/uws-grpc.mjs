/**
 * An app on uWebSockets.js with a gRPC server next to it, on real Node.js. Run it in a folder that has uWebSockets.js:
 *   cd <folder> && node <bareJS>/tests/uws-grpc.mjs
 */
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import net from 'node:net';
import { BareJS, bareAuth, createToken, rateLimit } from '../dist/node.js';
import { createGrpcFrameDecoder, defineService, frameGrpcMessage, grpc, proto } from '../dist/grpc.js';

const SECRET = 'uws-grpc-secret-0123456789-0123456789';
const OK = 0, RESOURCE_EXHAUSTED = 8, UNAUTHENTICATED = 16;
const N = 200;

const Num = proto.message({ n: proto.int32(1), who: proto.string(2) }, 'Num');
let handled = 0;
let release;
const held = new Promise((r) => { release = r; });
let isHeld = false;
const service = defineService('demo.Side', {
  Double: { request: Num, response: Num, handler: (x, ctx) => { handled++; return { n: x.n * 2, who: ctx.user.sub }; } },
  Hold: { request: Num, response: Num, handler: async (x) => { isHeld = true; await held; return { n: x.n, who: 'held' }; } },
  Count: { request: Num, response: Num, kind: 'server-stream', async *handler(x) { for (let i = 0; i < x.n; i++) { yield { n: i, who: '' }; await new Promise((r) => setImmediate(r)); } } }
});

const call = (session, method, n, token) => new Promise((resolve, reject) => {
  const req = session.request({ ':method': 'POST', ':path': `/demo.Side/${method}`, 'content-type': 'application/grpc', te: 'trailers', ...(token ? { authorization: `Bearer ${token}` } : {}) });
  const messages = [];
  const decoder = createGrpcFrameDecoder(1 << 20, (m) => { messages.push(Num.decode(m.slice())); });
  let status;
  req.on('response', (h) => { status ??= h['grpc-status']; });
  req.on('trailers', (h) => { status = h['grpc-status'] ?? status; });
  req.on('data', (chunk) => decoder.push(chunk));
  req.on('error', reject);
  req.on('end', () => resolve({ status: Number(status), messages }));
  req.end(frameGrpcMessage(Num.encode({ n, who: '' })));
});
const connect = (port) => {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  return session;
};
const isOpen = (port) => new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
  socket.on('error', () => resolve(false));
});
const start = async (setup) => {
  const app = new BareJS();
  setup(app);
  const side = grpc({ port: 0, hostname: '127.0.0.1', services: [service] });
  app.use(side);
  app.get('/double/:n', (ctx) => ({ n: Number(ctx.params.n) * 2, who: ctx.user?.sub }));
  app.ws('/echo', { message: (ws, m) => { ws.send(m); } });
  const server = await app.listen(0, '127.0.0.1', false, { engine: 'uws' });
  assert.ok(side.port > 0 && server.port > 0 && side.port !== server.port, 'two ports');
  return { app, http: server.port, grpc: side.port };
};
const refusesTakenPort = async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address();
  const app = new BareJS().get('/', () => 'up');
  app.use(grpc({ port, services: [service] }));
  await assert.rejects(async () => { await app.listen(0, '127.0.0.1', false, { engine: 'uws' }); }, /EADDRINUSE/);
  await new Promise((resolve) => blocker.close(resolve));
};
const token = await createToken({ sub: 'sar' }, SECRET);
const auth = { authorization: `Bearer ${token}` };

// 1. Both answer at the same time, with a stream and a WebSocket open, behind the same bareAuth()
{
  const { app, http, grpc: port } = await start((a) => a.use(bareAuth(SECRET)));
  const url = `http://127.0.0.1:${http}`;
  assert.equal((await fetch(`${url}/double/1`, { headers: auth })).headers.get('uwebsockets'), '20', 'HTTP is served by uWebSockets.js');
  assert.equal((await fetch(`${url}/double/1`)).status, 401);
  const session = connect(port);
  assert.equal((await call(session, 'Double', 1)).status, UNAUTHENTICATED);
  assert.equal(handled, 0, 'a call without a token does not reach the handler');

  const stream = call(session, 'Count', 500, token);
  const mixed = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const [viaHttp, viaGrpc] = await Promise.all([fetch(`${url}/double/${i}`, { headers: auth }).then((r) => r.json()), call(session, 'Double', i, token)]);
    return [viaHttp, viaGrpc.status, { ...viaGrpc.messages[0] }];
  }));
  mixed.forEach((got, i) => assert.deepEqual(got, [{ n: i * 2, who: 'sar' }, OK, { n: i * 2, who: 'sar' }]));
  assert.equal(handled, N);
  const counted = await stream;
  assert.deepEqual([counted.status, counted.messages.map((m) => m.n)], [OK, Array.from({ length: 500 }, (_, i) => i)]);

  // 2. stop() lets a running call end, then both ports are closed
  const last = call(session, 'Hold', 7, token);
  while (!isHeld) await new Promise((r) => setTimeout(r, 5));
  const stopped = app.stop();
  setTimeout(release, 100);
  const end = await last;
  assert.deepEqual([end.status, end.messages[0].n], [OK, 7]);
  await stopped;
  assert.deepEqual([await isOpen(http), await isOpen(port)], [false, false], 'no port is open after stop()');
  session.destroy();
}

// 3. One limit counts HTTP requests and gRPC calls of a client together
{
  const { app, http, grpc: port } = await start((a) => { a.use(rateLimit({ max: 5, windowMs: 60_000 })); a.use(bareAuth(SECRET)); });
  const session = connect(port);
  const get = async () => (await fetch(`http://127.0.0.1:${http}/double/1`, { headers: auth })).status;
  assert.deepEqual([await get(), await get(), await get()], [200, 200, 200]);
  assert.deepEqual([(await call(session, 'Double', 1, token)).status, (await call(session, 'Double', 1, token)).status], [OK, OK]);
  const before = handled;
  assert.equal((await call(session, 'Double', 1, token)).status, RESOURCE_EXHAUSTED);
  assert.equal(handled, before);
  assert.equal(await get(), 429);
  session.destroy();
  await app.stop();
  assert.deepEqual([await isOpen(http), await isOpen(port)], [false, false]);
}

// 4. A WebSocket on uWebSockets.js and a gRPC call at the same time
if (typeof WebSocket === 'function') {
  const { app, http, grpc: port } = await start((a) => a.use((ctx, next) => { ctx.user = { sub: 'ws' }; return next(); }));
  const session = connect(port);
  const ws = new WebSocket(`ws://127.0.0.1:${http}/echo`);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const echoed = new Promise((resolve) => { ws.onmessage = (e) => resolve(e.data); });
  ws.send('hi');
  assert.deepEqual([await echoed, (await call(session, 'Double', 4)).messages[0].n], ['hi', 8]);
  ws.close();
  session.destroy();
  await app.stop();
}

// 5. listen() rejects when the port of the gRPC server is taken
await refusesTakenPort();

console.log('✅ uWebSockets.js and barejs/grpc work side by side');
