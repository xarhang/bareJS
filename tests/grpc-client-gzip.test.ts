import { describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import { gzipSync } from 'node:zlib';
import { BareJS } from '../src/core/bare';
import { bareAuth, createToken } from '../src/security/auth';
import {
  GrpcError,
  GrpcStatus,
  createGrpcClient,
  createGrpcFrameDecoder,
  createGrpcServer,
  defineService,
  frameGrpcMessage,
  grpc,
  proto
} from '../src/grpc';

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const describeGrpc = isDeno ? describe.skip : describe;

// Test-only self-signed localhost EC P-256 cert (matches tests/grpc.test.ts)
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQggupBn/d5Fbswqcmo
shLP8KVMRa+iooELNKlq//d2wSChRANCAATbZV6fgGwKDXI0oxNy9NhIyIQoP8eN
IiUFIMSlY7hvwgJzh7hbyr0rm4SOhEzFoBezfdV2GFNCcW1UmyRywsCJ
-----END PRIVATE KEY-----`;

const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUVEH0iRBjMLuCv2sUAKHckveExVEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyNzA1MjYzNFoXDTM2MTIyNDA1
MjYzNFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAE22Ven4BsCg1yNKMTcvTYSMiEKD/HjSIlBSDEpWO4b8ICc4e4W8q9K5uE
joRMxaAXs33VdhhTQnFtVJskcsLAiaNvMG0wHQYDVR0OBBYEFJO2/74XaAgq6bl2
1pf9vIXfOeldMB8GA1UdIwQYMBaAFJO2/74XaAgq6bl21pf9vIXfOeldMA8GA1Ud
EwEB/wQFMAMBAf8wGgYDVR0RBBMwEYIJbG9jYWxob3N0hwR/AAABMAoGCCqGSM49
BAMCA0cAMEQCIGE61vgfQZ+MzIrl6g+1JuQUucJf2fpyGcC+Opn6Imh7AiBXh+vk
E2JjRpu7aWiBqHefEnd9s356h65F2Rim7/5gOw==
-----END CERTIFICATE-----`;

const Msg = proto.message({ text: proto.string(1), num: proto.int32(2) }, 'Msg');

function rawCall(
  client: http2.ClientHttp2Session,
  path: string,
  body: Uint8Array,
  headers: Record<string, string> = {}
): Promise<{ status: string; message: string; encoding: string; compressedFrames: number; frames: Uint8Array[] }> {
  return new Promise((resolve, reject) => {
    const req = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/grpc',
      te: 'trailers',
      ...headers
    });
    let status = '';
    let message = '';
    let encoding = '';
    let compressedFrames = 0;
    const frames: Uint8Array[] = [];
    const decoder = createGrpcFrameDecoder(
      4 * 1024 * 1024,
      (payload, compressed) => {
        if (compressed) compressedFrames++;
        frames.push(payload);
      },
      { allowCompressed: true }
    );
    req.on('response', (h) => {
      if (h['grpc-status'] !== undefined) status = String(h['grpc-status']);
      if (h['grpc-message'] !== undefined) message = String(h['grpc-message']);
      if (h['grpc-encoding'] !== undefined) encoding = String(h['grpc-encoding']);
    });
    req.on('trailers', (h) => {
      if (h['grpc-status'] !== undefined) status = String(h['grpc-status']);
      if (h['grpc-message'] !== undefined) message = String(h['grpc-message']);
    });
    req.on('data', (chunk: Buffer) => decoder.push(chunk));
    req.on('end', () => resolve({ status, message, encoding, compressedFrames, frames }));
    req.on('error', reject);
    req.end(body);
  });
}

describeGrpc('createGrpcClient()', () => {
  it('supports unary, server-stream, client-stream, bidi-stream, errors, deadline, cancel, and auth metadata', async () => {
    const secret = 'grpc-client-test-secret-0123456789abcdef';
    const token = await createToken({ sub: 'client-1' }, secret);

    const echoSvc = defineService('demo.Echo', {
      Unary: {
        request: Msg,
        response: Msg,
        handler(req, ctx) {
          if (req.num === -1) throw new GrpcError(GrpcStatus.NOT_FOUND, 'missing item');
          return { text: `${req.text}:${String((ctx.user as any)?.sub ?? '')}`, num: req.num * 2 };
        }
      },
      ServerStream: {
        kind: 'server-stream',
        request: Msg,
        response: Msg,
        async *handler(req) {
          for (let i = 0; i < req.num; i++) yield { text: req.text, num: i };
        }
      },
      ClientStream: {
        kind: 'client-stream',
        request: Msg,
        response: Msg,
        async handler(stream) {
          let sum = 0;
          const parts: string[] = [];
          for await (const m of stream) {
            sum += m.num;
            parts.push(m.text);
          }
          return { text: parts.join(','), num: sum };
        }
      },
      BidiStream: {
        kind: 'bidi-stream',
        request: Msg,
        response: Msg,
        async *handler(stream) {
          for await (const m of stream) yield { text: m.text.toUpperCase(), num: m.num + 1 };
        }
      },
      Slow: {
        request: Msg,
        response: Msg,
        async handler(_req, ctx) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 5000);
            ctx.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true }
            );
          });
          return { text: 'done', num: 0 };
        }
      }
    });

    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [echoSvc] });
    const app = new BareJS().use(bareAuth({ secret })).use(plugin);
    await app.listen(0, '127.0.0.1');

    const unauth = createGrpcClient(`127.0.0.1:${plugin.port}`, echoSvc);
    const client = createGrpcClient(`http://127.0.0.1:${plugin.port}`, echoSvc, {
      metadata: { authorization: `Bearer ${token}` }
    });

    try {
      await expect(unauth.Unary({ text: 'hi', num: 1 })).rejects.toMatchObject({
        status: GrpcStatus.UNAUTHENTICATED
      });

      const u = await client.Unary({ text: 'hi', num: 21 });
      expect(u).toEqual({ text: 'hi:client-1', num: 42 });

      await expect(client.Unary({ text: 'x', num: -1 })).rejects.toMatchObject({
        status: GrpcStatus.NOT_FOUND,
        details: 'missing item'
      });

      const ss: Array<{ text: string; num: number }> = [];
      for await (const m of client.ServerStream({ text: 's', num: 3 })) ss.push(m);
      expect(ss).toEqual([
        { text: 's', num: 0 },
        { text: 's', num: 1 },
        { text: 's', num: 2 }
      ]);

      const cs = await client.ClientStream([
        { text: 'a', num: 10 },
        { text: 'b', num: 20 }
      ]);
      expect(cs).toEqual({ text: 'a,b', num: 30 });

      const bd: Array<{ text: string; num: number }> = [];
      for await (const m of client.BidiStream([
        { text: 'x', num: 1 },
        { text: 'y', num: 2 }
      ])) {
        bd.push(m);
      }
      expect(bd).toEqual([
        { text: 'X', num: 2 },
        { text: 'Y', num: 3 }
      ]);

      await expect(client.Slow({ text: 'wait', num: 0 }, { timeoutMs: 40 })).rejects.toMatchObject({
        status: GrpcStatus.DEADLINE_EXCEEDED
      });

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30);
      await expect(client.Slow({ text: 'cancel', num: 0 }, { signal: ac.signal })).rejects.toMatchObject({
        status: GrpcStatus.CANCELLED
      });
    } finally {
      await unauth.close();
      await client.close();
      await app.stop(true);
    }
  });

  it('supports TLS (https://) and handler-less client service definitions', async () => {
    const serverDef = defineService('tls.Svc', {
      Echo: { request: Msg, response: Msg, handler: (r) => ({ text: `tls:${r.text}`, num: r.num }) }
    });
    const server = createGrpcServer().service(serverDef.name, serverDef.methods);
    const handle = await server.listen(0, {
      host: '127.0.0.1',
      tls: { key: TEST_KEY, cert: TEST_CERT }
    });

    const clientDef = {
      name: 'tls.Svc',
      methods: {
        Echo: { request: Msg, response: Msg }
      }
    };
    const client = createGrpcClient(`https://127.0.0.1:${handle.port}`, clientDef, {
      tls: { ca: TEST_CERT, servername: 'localhost' }
    });

    try {
      expect(await client.Echo({ text: 'ok', num: 7 })).toEqual({ text: 'tls:ok', num: 7 });
    } finally {
      await client.close();
      await handle.stop(0);
    }
  });
});

describeGrpc('gRPC opt-in gzip compression & bomb protection', () => {
  const bigText = 'barejs-gzip-compressible-'.repeat(200);

  it('rejects compressed frames by default (compression omitted)', async () => {
    const server = createGrpcServer().service('z.Off', {
      Echo: { request: Msg, response: Msg, handler: (r) => r }
    });
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const h2 = http2.connect(`http://127.0.0.1:${handle.port}`);
    try {
      const zipped = gzipSync(Msg.encode({ text: bigText, num: 1 }));
      const res = await rawCall(h2, '/z.Off/Echo', frameGrpcMessage(zipped, true), {
        'grpc-encoding': 'gzip'
      });
      expect(res.status).toBe(String(GrpcStatus.UNIMPLEMENTED));
    } finally {
      h2.close();
      await handle.stop(0);
    }
  });

  it('round-trips gzip unary & streaming calls, emits grpc-encoding: gzip, and blocks invalid/bomb payloads', async () => {
    const svc = defineService('z.On', {
      Echo: { request: Msg, response: Msg, handler: (r) => r },
      Stream: {
        kind: 'server-stream',
        request: Msg,
        response: Msg,
        async *handler(r) {
          yield r;
          yield { text: r.text, num: r.num + 1 };
        }
      }
    });

    const server = createGrpcServer({ compression: 'gzip', maxMessageBytes: 16 * 1024 }).service(
      svc.name,
      svc.methods
    );
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const client = createGrpcClient(`http://127.0.0.1:${handle.port}`, svc, { compression: 'gzip' });
    const raw = http2.connect(`http://127.0.0.1:${handle.port}`);

    try {
      // Typed client round-trip (unary + server stream)
      const u = await client.Echo({ text: bigText, num: 5 });
      expect(u).toEqual({ text: bigText, num: 5 });
      const items: Array<{ text: string; num: number }> = [];
      for await (const m of client.Stream({ text: bigText, num: 10 })) items.push(m);
      expect(items.length).toBe(2);
      expect(items[1]!.num).toBe(11);

      // Confirm wire response uses grpc-encoding: gzip and compression flag = 1
      const zipped = gzipSync(Msg.encode({ text: bigText, num: 9 }));
      const okRaw = await rawCall(raw, '/z.On/Echo', frameGrpcMessage(zipped, true), {
        'grpc-encoding': 'gzip',
        'grpc-accept-encoding': 'identity,gzip'
      });
      expect(okRaw.status).toBe('0');
      expect(okRaw.encoding).toBe('gzip');
      expect(okRaw.compressedFrames).toBe(1);

      // Unsupported encoding -> UNIMPLEMENTED
      const badEnc = await rawCall(raw, '/z.On/Echo', frameGrpcMessage(Msg.encode({ text: 'a', num: 1 })), {
        'grpc-encoding': 'br'
      });
      expect(badEnc.status).toBe(String(GrpcStatus.UNIMPLEMENTED));

      // Compressed frame without grpc-encoding: gzip -> INTERNAL
      const noHeader = await rawCall(raw, '/z.On/Echo', frameGrpcMessage(zipped, true));
      expect(noHeader.status).toBe(String(GrpcStatus.INTERNAL));

      // Corrupt gzip -> INTERNAL
      const corrupt = await rawCall(raw, '/z.On/Echo', frameGrpcMessage(Buffer.from([0x1f, 0x8b, 0xff, 0xff]), true), {
        'grpc-encoding': 'gzip'
      });
      expect(corrupt.status).toBe(String(GrpcStatus.INTERNAL));

      // Decompression bomb: ~2 KB gzip -> 2 MB uncompressed against 16 KB limit -> RESOURCE_EXHAUSTED
      const bomb = gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x41));
      expect(bomb.byteLength).toBeLessThan(16 * 1024);
      const bombRes = await rawCall(raw, '/z.On/Echo', frameGrpcMessage(bomb, true), {
        'grpc-encoding': 'gzip'
      });
      expect(bombRes.status).toBe(String(GrpcStatus.RESOURCE_EXHAUSTED));

      // Server remains healthy after bomb rejection
      expect(await client.Echo({ text: 'still-alive', num: 1 })).toEqual({ text: 'still-alive', num: 1 });
    } finally {
      raw.close();
      await client.close();
      await handle.stop(0);
    }
  });
});
