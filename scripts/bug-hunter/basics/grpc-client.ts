/** The gRPC client, gzip, health checking and reflection, and the Vercel adapter. */
import { LAO, checksOf, eq, failsWith, is, makeCertificate, ok, until, type Tools } from './lib.ts';

const check = checksOf('grpc');
const empty = new Uint8Array();

const start = async (t: Tools, options: any = {}, extra: any[] = [], listen: any = {}) => {
  const g = t.lib;
  const Msg = g.proto.message({ data: g.proto.bytes(1), num: g.proto.int32(2) }, 'Msg');
  const Deep = g.proto.message({ a: g.proto.nested(1, g.proto.message({ b: g.proto.nested(1, Msg) }, 'B')) }, 'Deep');
  const seen: any = { metadata: undefined, ended: 0 };
  const svc = g.defineService('b.Svc', {
    Echo: { request: Msg, response: Msg, handler: (r: any, ctx: any) => { seen.metadata = { ...ctx.metadata }; return r; } },
    Deep: { request: Msg, response: Deep, handler: (r: any) => ({ a: { b: r } }) },
    Hang: { request: Msg, response: Msg, handler: () => new Promise(() => {}) },
    Down: { kind: 'server-stream', request: Msg, response: Msg, async *handler(r: any) { try { for (let num = 0; num < r.num; num++) yield { data: empty, num }; } finally { seen.ended++; } } }
  });
  const server = g.createGrpcServer(options);
  for (const s of [svc, ...extra]) server.service(s.name, s.methods);
  const handle = await server.listen(0, { host: '127.0.0.1', ...listen });
  t.cleanup(() => handle.stop(0));
  const connect = (clientOptions: any = {}, service: any = svc) => {
    const client = g.createGrpcClient(`${listen.tls ? 'https' : 'http'}://127.0.0.1:${handle.port}`, service, clientOptions);
    t.cleanup(() => client.close(0));
    return client;
  };
  return { g, svc, seen, handle, connect };
};

check({ covers: ['createGrpcClient', 'createGrpcClient.{timeoutMs,metadata,maxMessageBytes,maxDepth}', 'createGrpcClient().close()', 'GrpcCallOptions.{timeoutMs,metadata,signal}'], kind: 'basic', name: 'client: calls, streams, limits, metadata, close' }, async (t) => {
  const { g, seen, connect } = await start(t);
  const S = g.GrpcStatus;
  const client = connect({ metadata: { 'x-all': 'a', 'x-both': 'a' } });
  const data = new TextEncoder().encode(LAO);
  const reply = await client.Echo({ data, num: 5 }, { metadata: { 'x-one': 'b', 'x-both': 'b' } });
  eq([new TextDecoder().decode(reply.data), reply.num], [LAO, 5]);
  eq([seen.metadata['x-all'], seen.metadata['x-one'], seen.metadata['x-both']], ['a', 'b', 'b']);
  const got: number[] = [];
  for await (const m of client.Down({ data: empty, num: 100 })) { got.push(m.num); if (m.num === 40) break; }
  is(got.length, 41);
  await until(() => seen.ended === 1);
  await failsWith(() => client.Hang({ data: empty, num: 1 }, { timeoutMs: 30 }), S.DEADLINE_EXCEEDED);
  await failsWith(() => connect({ timeoutMs: 30 }).Hang({ data: empty, num: 1 }), S.DEADLINE_EXCEEDED);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  await failsWith(() => client.Hang({ data: empty, num: 1 }, { signal: stop.signal }), S.CANCELLED);
  await failsWith(() => connect({ maxMessageBytes: 100 }).Echo({ data: new Uint8Array(200), num: 1 }), S.RESOURCE_EXHAUSTED);
  is((await connect({ maxDepth: 3 }).Deep({ data: empty, num: 3 })).a.b.num, 3);
  await failsWith(() => connect({ maxDepth: 1 }).Deep({ data: empty, num: 3 }), /./);
  await client.close();
  await failsWith(() => client.Echo({ data: empty, num: 1 }), S.CANCELLED);
});
check({ covers: ['createGrpcClient.compression', 'createGrpcServer.compression', 'grpc.compression', 'createGrpcFrameDecoder.allowCompressed'], kind: 'basic', name: 'gzip works both ways when it is on, and is refused when it is off' }, async (t) => {
  const data = new Uint8Array(100_000).fill(7);
  const on = await start(t, { compression: 'gzip' });
  eq(new Uint8Array((await on.connect({ compression: 'gzip' }).Echo({ data, num: 1 })).data), data);
  const off = await start(t);
  await failsWith(() => off.connect({ compression: 'gzip' }).Echo({ data, num: 1 }), on.g.GrpcStatus.UNIMPLEMENTED);
  const { createGrpcFrameDecoder, frameGrpcMessage, grpc } = t.lib;
  const got: boolean[] = [];
  createGrpcFrameDecoder(100, (_: Uint8Array, packed: boolean) => got.push(packed), { allowCompressed: true }).push(frameGrpcMessage(empty, true));
  eq(got, [true]);
  await failsWith(() => createGrpcFrameDecoder(100, () => {}).push(frameGrpcMessage(empty, true)), /./);
  const plugin = grpc({ port: 0, host: '127.0.0.1', services: [on.svc], compression: 'gzip' });
  await t.serve(new t.App().use(plugin));
  const client = t.lib.createGrpcClient(`http://127.0.0.1:${plugin.port}`, on.svc, { compression: 'gzip' });
  t.cleanup(() => client.close(0));
  is((await client.Echo({ data, num: 9 })).num, 9);
});
check({ covers: ['createGrpcClient.tls', 'createGrpcClient.tls.{ca,cert,key,rejectUnauthorized,servername}'], kind: 'basic', name: 'client: TLS checks the certificate' }, async (t) => {
  const CERT = makeCertificate();
  const { connect } = await start(t, {}, [], { tls: CERT });
  const call = (tls: any) => connect({ tls }).Echo({ data: empty, num: 4 }, { timeoutMs: 5000 });
  await failsWith(() => call({}), t.lib.GrpcStatus.UNAVAILABLE);
  await failsWith(() => call({ ca: CERT.cert, servername: 'other.test' }), t.lib.GrpcStatus.UNAVAILABLE);
  is((await call({ ca: CERT.cert, servername: 'localhost' })).num, 4);
  is((await call({ rejectUnauthorized: false, cert: CERT.cert, key: CERT.key })).num, 4);
});
check({
  covers: ['GrpcHealthStatus', 'createGrpcHealth', 'createGrpcHealth.{initialStatus,services,maxListServices}', 'createGrpcHealth().{name,methods}', 'createGrpcHealth().{setStatus,getStatus,clearStatus,shutdown,resume}()', '{createGrpcServer,grpc}.{health,reflection}', 'createGrpcReflection', 'createGrpcReflection.version'],
  kind: 'basic', name: 'health checking and reflection'
}, async (t) => {
  const { g, connect } = await start(t, { health: true, reflection: true });
  const { GrpcHealthStatus: H, GrpcStatus: S, createGrpcHealth, createGrpcReflection, grpc } = g;
  const h = createGrpcHealth({ initialStatus: H.NOT_SERVING, services: { a: H.SERVING }, maxListServices: 2 });
  eq([h.name, h.getStatus(), h.getStatus('a'), h.getStatus('b')], ['grpc.health.v1.Health', H.NOT_SERVING, H.SERVING, undefined]);
  eq(Object.keys(h.methods).sort(), ['Check', 'List', 'Watch']);
  h.shutdown();
  h.setStatus('a', H.SERVING);
  is(h.getStatus('a'), H.NOT_SERVING);
  h.resume();
  is(h.getStatus('a'), H.SERVING);
  h.setStatus('b', H.SERVING);
  await failsWith(() => h.methods.List.handler({}, {}), S.RESOURCE_EXHAUSTED);
  h.clearStatus('b');
  is(Object.keys(h.methods.List.handler({}, {}).statuses).length, 2);
  is((await connect({}, h).Check({ service: 'b.Svc' })).status, H.SERVING);
  await failsWith(() => connect({}, h).Check({ service: 'none' }), S.NOT_FOUND);
  const services = async (client: any) => { for await (const a of client.ServerReflectionInfo([{ list_services: '' }])) return a.list_services_response.service.map((s: any) => s.name); };
  for (const version of ['v1', 'v1alpha']) {
    const names = await services(connect({}, createGrpcReflection([], { version })));
    ok(names.includes('b.Svc') && names.includes('grpc.health.v1.Health'), String(names));
  }
  const Msg = g.proto.message({ num: g.proto.int32(1) }, 'Msg');
  const plugin = grpc({ port: 0, host: '127.0.0.1', services: [g.defineService('p.Svc', { Get: { request: Msg, response: Msg, handler: (r: any) => r } })], health: true, reflection: true });
  await t.serve(new t.App().use(plugin));
  const to = (service: any) => { const c = g.createGrpcClient(`http://127.0.0.1:${plugin.port}`, service); t.cleanup(() => c.close(0)); return c; };
  is((await to(h).Check({ service: '' })).status, H.SERVING);
  ok((await services(to(createGrpcReflection([])))).includes('p.Svc'));
});
check({ covers: ['createGrpcClient', 'createGrpcHealth', 'createGrpcReflection', 'createGrpcClient.{timeoutMs,maxMessageBytes,maxDepth,compression}', 'createGrpcHealth.{initialStatus,maxListServices}', 'createGrpcReflection.version', 'createGrpcServer.compression'], kind: 'wrong-input', name: 'wrong options and an address without a server are errors' }, async (t) => {
  const { createGrpcClient, createGrpcHealth, createGrpcReflection, createGrpcServer, GrpcStatus, proto, defineService } = t.lib;
  const Msg = proto.message({ num: proto.int32(1) }, 'Msg');
  const svc = defineService('w.Svc', { Get: { request: Msg, response: Msg, handler: (r: any) => r } });
  for (const target of ['', null, 'ftp://x']) await failsWith(() => createGrpcClient(target, svc), /./);
  await failsWith(() => createGrpcClient('http://127.0.0.1:1', null), /./);
  for (const o of [{ timeoutMs: 0 }, { timeoutMs: NaN }, { maxMessageBytes: -1 }, { maxDepth: 0 }, { compression: 'br' }]) await failsWith(() => createGrpcClient('http://127.0.0.1:1', svc, o), /./);
  for (const o of [{ initialStatus: 9 }, { maxListServices: 0 }, { services: { a: -1 } }]) await failsWith(() => createGrpcHealth(o), /./);
  await failsWith(() => createGrpcReflection([svc], { version: 'v2' }), /./);
  await failsWith(() => createGrpcServer({ compression: 'br' }), /./);
  const client = createGrpcClient('http://127.0.0.1:1', svc);
  t.cleanup(() => client.close(0));
  await failsWith(() => client.Get({ num: 1 }), GrpcStatus.UNAVAILABLE);
});

checksOf('vercel')({ covers: ['handle'], kind: 'basic', name: 'passes request, address, environment and waitUntil' }, async (t) => {
  const { BareEdge } = await t.load('edge');
  process.env.BASIC_VERCEL = LAO;
  t.cleanup(() => { delete process.env.BASIC_VERCEL; });
  const waited: any[] = [];
  const app = new BareEdge().get('/', (c: any) => { c.executionCtx?.waitUntil(Promise.resolve(1)); return { ip: c.ip, env: c.env.BASIC_VERCEL }; });
  const r = await t.lib.handle(app)(new Request('http://x.test/', { headers: { 'x-real-ip': '203.0.113.5' } }), { waitUntil: (p: any) => waited.push(p) });
  eq([r.status, await r.json(), waited.length], [200, { ip: '203.0.113.5', env: LAO }, 1]);
  is((await t.lib.handle(app)(new Request('http://x.test/'))).status, 200);
});
