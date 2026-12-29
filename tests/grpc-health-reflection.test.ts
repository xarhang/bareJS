import { describe, expect, it } from 'bun:test';
import http2 from 'node:http2';
import { BareJS } from '../src/core/bare';
import { bareAuth, createToken } from '../src/security/auth';
import {
  GrpcHealthStatus,
  GrpcStatus,
  createGrpcFrameDecoder,
  createGrpcHealth,
  createGrpcReflection,
  createGrpcServer,
  defineService,
  frameGrpcMessage,
  grpc,
  proto
} from '../src/grpc';

const isDeno = typeof (globalThis as any).Deno !== 'undefined';
const describeGrpc = isDeno ? describe.skip : describe;

const HealthCheckRequest = proto.message({ service: proto.string(1) }, 'HealthCheckRequest');
const HealthCheckResponse = proto.message(
  { status: proto.enum(1, GrpcHealthStatus) },
  'HealthCheckResponse'
);
const HealthListRequest = proto.message({}, 'HealthListRequest');
const HealthListResponse = proto.message(
  { statuses: proto.map(1, proto.string(1), proto.nested(2, HealthCheckResponse)) },
  'HealthListResponse'
);

const ServerReflectionRequest = proto.message(
  {
    host: proto.string(1),
    file_by_filename: proto.optional(proto.string(3)),
    file_containing_symbol: proto.optional(proto.string(4)),
    all_extension_numbers_of_type: proto.optional(proto.string(6)),
    list_services: proto.optional(proto.string(7))
  },
  'ServerReflectionRequest'
);
const FileDescriptorResponse = proto.message(
  { file_descriptor_proto: proto.repeated(proto.bytes(1)) },
  'FileDescriptorResponse'
);
const ExtensionNumberResponse = proto.message(
  { base_type_name: proto.string(1), extension_number: proto.repeated(proto.int32(2)) },
  'ExtensionNumberResponse'
);
const ServiceResponse = proto.message({ name: proto.string(1) }, 'ServiceResponse');
const ListServiceResponse = proto.message(
  { service: proto.repeated(proto.nested(1, ServiceResponse)) },
  'ListServiceResponse'
);
const ErrorResponse = proto.message(
  { error_code: proto.int32(1), error_message: proto.string(2) },
  'ErrorResponse'
);
const ServerReflectionResponse = proto.message(
  {
    valid_host: proto.string(1),
    original_request: proto.optional(proto.nested(2, ServerReflectionRequest)),
    file_descriptor_response: proto.optional(proto.nested(4, FileDescriptorResponse)),
    all_extension_numbers_response: proto.optional(proto.nested(5, ExtensionNumberResponse)),
    list_services_response: proto.optional(proto.nested(6, ListServiceResponse)),
    error_response: proto.optional(proto.nested(7, ErrorResponse))
  },
  'ServerReflectionResponse'
);

// Minimal FileDescriptorProto decoder to assert generated descriptor structure directly in tests
const FdEnumValue = proto.message({ name: proto.string(1), number: proto.int32(2) });
const FdEnumOptions = proto.message({ allow_alias: proto.optional(proto.bool(2)) });
const FdEnum = proto.message({
  name: proto.string(1),
  value: proto.repeated(proto.nested(2, FdEnumValue)),
  options: proto.optional(proto.nested(3, FdEnumOptions))
});
const FdField = proto.message({
  name: proto.string(1),
  number: proto.int32(3),
  label: proto.int32(4),
  type: proto.int32(5),
  type_name: proto.optional(proto.string(6)),
  oneof_index: proto.optional(proto.int32(9)),
  json_name: proto.optional(proto.string(10)),
  proto3_optional: proto.optional(proto.bool(17))
});
const FdMsgOpts = proto.message({ map_entry: proto.optional(proto.bool(7)) });
const FdNested = proto.message({
  name: proto.string(1),
  field: proto.repeated(proto.nested(2, FdField)),
  options: proto.optional(proto.nested(7, FdMsgOpts))
});
const FdOneof = proto.message({ name: proto.string(1) });
const FdMessage = proto.message({
  name: proto.string(1),
  field: proto.repeated(proto.nested(2, FdField)),
  nested_type: proto.repeated(proto.nested(3, FdNested)),
  oneof_decl: proto.repeated(proto.nested(8, FdOneof))
});
const FdMethod = proto.message({
  name: proto.string(1),
  input_type: proto.string(2),
  output_type: proto.string(3),
  client_streaming: proto.optional(proto.bool(5)),
  server_streaming: proto.optional(proto.bool(6))
});
const FdService = proto.message({
  name: proto.string(1),
  method: proto.repeated(proto.nested(2, FdMethod))
});
const FileDescriptorProto = proto.message({
  name: proto.string(1),
  package: proto.optional(proto.string(2)),
  message_type: proto.repeated(proto.nested(4, FdMessage)),
  enum_type: proto.repeated(proto.nested(5, FdEnum)),
  service: proto.repeated(proto.nested(6, FdService)),
  syntax: proto.optional(proto.string(12))
});

function unaryCall(
  client: http2.ClientHttp2Session,
  path: string,
  payload: Uint8Array,
  headers: Record<string, string> = {}
): Promise<{ status: string; message: string; frames: Uint8Array[] }> {
  return new Promise((resolve, reject) => {
    const req = client.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/grpc',
      te: 'trailers',
      ...headers
    });
    const frames: Uint8Array[] = [];
    const decoder = createGrpcFrameDecoder(4 * 1024 * 1024, (data) => frames.push(data));
    let status = '';
    let message = '';
    req.on('response', (h) => {
      if (h['grpc-status'] !== undefined) status = String(h['grpc-status']);
      if (h['grpc-message'] !== undefined) message = String(h['grpc-message']);
    });
    req.on('trailers', (h) => {
      if (h['grpc-status'] !== undefined) status = String(h['grpc-status']);
      if (h['grpc-message'] !== undefined) message = String(h['grpc-message']);
    });
    req.on('data', (chunk: Buffer) => decoder.push(chunk));
    req.on('end', () => resolve({ status, message, frames }));
    req.on('error', reject);
    req.end(frameGrpcMessage(payload));
  });
}

describeGrpc('gRPC Health Checking (grpc.health.v1.Health)', () => {
  it('validates options and status codes', () => {
    expect(() => createGrpcHealth({ maxListServices: 0 })).toThrow(RangeError);
    expect(() => createGrpcHealth({ initialStatus: 9 as any })).toThrow(RangeError);
    const h = createGrpcHealth();
    expect(() => h.setStatus('a.S', -1 as any)).toThrow(RangeError);
    expect(() => h.setStatus('a.S', 4 as any)).toThrow(RangeError);
  });

  it('supports Check, List, setStatus, clearStatus, shutdown, and resume', async () => {
    const health = createGrpcHealth({
      services: { 'shop.Orders': GrpcHealthStatus.SERVING }
    });
    const Req = proto.message({ id: proto.int32(1) }, 'OrderReq');
    const server = createGrpcServer({ health })
      .service('shop.Orders', {
        Get: { request: Req, response: Req, handler: (r) => r }
      });
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const client = http2.connect(`http://127.0.0.1:${handle.port}`);

    try {
      const checkAll = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: '' }));
      expect(checkAll.status).toBe('0');
      expect(HealthCheckResponse.decode(checkAll.frames[0]!).status).toBe(GrpcHealthStatus.SERVING);

      const checkSvc = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: 'shop.Orders' }));
      expect(checkSvc.status).toBe('0');
      expect(HealthCheckResponse.decode(checkSvc.frames[0]!).status).toBe(GrpcHealthStatus.SERVING);

      const checkMissing = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: 'missing.Svc' }));
      expect(checkMissing.status).toBe(String(GrpcStatus.NOT_FOUND));

      health.setStatus('shop.Orders', GrpcHealthStatus.NOT_SERVING);
      const checkDown = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: 'shop.Orders' }));
      expect(HealthCheckResponse.decode(checkDown.frames[0]!).status).toBe(GrpcHealthStatus.NOT_SERVING);

      const list = await unaryCall(client, '/grpc.health.v1.Health/List', HealthListRequest.encode({}));
      expect(list.status).toBe('0');
      const decodedList = HealthListResponse.decode(list.frames[0]!);
      expect(decodedList.statuses['']?.status).toBe(GrpcHealthStatus.SERVING);
      expect(decodedList.statuses['shop.Orders']?.status).toBe(GrpcHealthStatus.NOT_SERVING);

      health.shutdown();
      health.setStatus('shop.Orders', GrpcHealthStatus.SERVING); // ignored during shutdown
      expect(health.getStatus('shop.Orders')).toBe(GrpcHealthStatus.NOT_SERVING);
      expect(health.getStatus('')).toBe(GrpcHealthStatus.NOT_SERVING);

      health.resume();
      health.setStatus('shop.Orders', GrpcHealthStatus.SERVING);
      expect(health.getStatus('shop.Orders')).toBe(GrpcHealthStatus.SERVING);

      health.clearStatus('shop.Orders');
      const checkCleared = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: 'shop.Orders' }));
      expect(checkCleared.status).toBe(String(GrpcStatus.NOT_FOUND));
    } finally {
      client.close();
      await handle.stop(0);
    }
  });

  it('enforces maxListServices with RESOURCE_EXHAUSTED', async () => {
    const health = createGrpcHealth({
      maxListServices: 1,
      services: { 'a.One': GrpcHealthStatus.SERVING }
    });
    const server = createGrpcServer({ health });
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const client = http2.connect(`http://127.0.0.1:${handle.port}`);
    try {
      const res = await unaryCall(client, '/grpc.health.v1.Health/List', HealthListRequest.encode({}));
      expect(res.status).toBe(String(GrpcStatus.RESOURCE_EXHAUSTED));
    } finally {
      client.close();
      await handle.stop(0);
    }
  });

  it('streams Watch updates, deduplicates repeats, sends SERVICE_UNKNOWN for missing, and cleans up on cancel', async () => {
    const health = createGrpcHealth();
    const server = createGrpcServer({ health });
    const handle = await server.listen(0, { host: '127.0.0.1' });
    const client = http2.connect(`http://127.0.0.1:${handle.port}`);

    try {
      const req = client.request({
        ':method': 'POST',
        ':path': '/grpc.health.v1.Health/Watch',
        'content-type': 'application/grpc',
        te: 'trailers'
      });
      const seen: number[] = [];
      let waiters: Array<() => void> = [];
      const decoder = createGrpcFrameDecoder(1024 * 1024, (data) => {
        seen.push(HealthCheckResponse.decode(data).status);
        const w = waiters;
        waiters = [];
        for (const fn of w) fn();
      });
      const waitCount = (n: number) =>
        seen.length >= n
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              const check = () => (seen.length >= n ? resolve() : waiters.push(check));
              waiters.push(check);
            });

      req.on('data', (chunk: Buffer) => decoder.push(chunk));
      req.on('error', () => {});
      req.end(frameGrpcMessage(HealthCheckRequest.encode({ service: 'later.Svc' })));

      await waitCount(1);
      expect(seen).toEqual([GrpcHealthStatus.SERVICE_UNKNOWN]);

      health.setStatus('later.Svc', GrpcHealthStatus.SERVING);
      await waitCount(2);
      health.setStatus('later.Svc', GrpcHealthStatus.SERVING); // duplicate ignored
      health.setStatus('later.Svc', GrpcHealthStatus.NOT_SERVING);
      await waitCount(3);
      expect(seen).toEqual([
        GrpcHealthStatus.SERVICE_UNKNOWN,
        GrpcHealthStatus.SERVING,
        GrpcHealthStatus.NOT_SERVING
      ]);

      req.close(http2.constants.NGHTTP2_CANCEL);
      await new Promise((r) => setTimeout(r, 30));
      // Subsequent updates after cancel should not throw or leak
      health.setStatus('later.Svc', GrpcHealthStatus.SERVING);
    } finally {
      client.close();
      await handle.stop(0);
    }
  });

  it('auto-tracks services with health: true and marks NOT_SERVING on shutdown', async () => {
    const controller = createGrpcHealth();
    const Req = proto.message({ x: proto.int32(1) }, 'X');
    const server = createGrpcServer({ health: controller }).service('demo.Api', {
      Ping: { request: Req, response: Req, handler: (r) => r }
    });
    const handle = await server.listen(0, { host: '127.0.0.1' });
    await handle.stop(0);
    expect(controller.getStatus('')).toBe(GrpcHealthStatus.NOT_SERVING);

    const autoServer = createGrpcServer({ health: true }).service('demo.Auto', {
      Ping: { request: Req, response: Req, handler: (r) => r }
    });
    const autoHandle = await autoServer.listen(0, { host: '127.0.0.1' });
    const client = http2.connect(`http://127.0.0.1:${autoHandle.port}`);
    try {
      const check = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: 'demo.Auto' }));
      expect(check.status).toBe('0');
      expect(HealthCheckResponse.decode(check.frames[0]!).status).toBe(GrpcHealthStatus.SERVING);
    } finally {
      client.close();
      await autoHandle.stop(0);
    }
  });
});

describeGrpc('gRPC Server Reflection (v1 & v1alpha)', () => {
  const Color = { COLOR_UNKNOWN: 0, COLOR_RED: 1, COLOR_CRIMSON: 1 } as const;
  const Meta = proto.message({ note: proto.string(1) }, 'Meta');
  const Item = proto.message(
    {
      id: proto.int32(1),
      color: proto.enum(2, Color),
      label: proto.optional(proto.string(3)),
      tags: proto.repeated(proto.string(4)),
      attrs: proto.map(5, proto.string(1), proto.nested(2, Meta))
    },
    'Item'
  );

  function reflectExchange(
    client: http2.ClientHttp2Session,
    path: string,
    requests: Array<Record<string, any>>
  ): Promise<Array<any>> {
    return new Promise((resolve, reject) => {
      const req = client.request({
        ':method': 'POST',
        ':path': path,
        'content-type': 'application/grpc',
        te: 'trailers'
      });
      const responses: Array<any> = [];
      const decoder = createGrpcFrameDecoder(4 * 1024 * 1024, (data) => {
        responses.push(ServerReflectionResponse.decode(data));
      });
      req.on('data', (chunk: Buffer) => decoder.push(chunk));
      req.on('end', () => resolve(responses));
      req.on('error', reject);
      for (const r of requests) {
        req.write(frameGrpcMessage(ServerReflectionRequest.encode(r)));
      }
      req.end();
    });
  }

  it('serves v1 and v1alpha reflection descriptors and keeps plugin.toProto() clean', async () => {
    const items = defineService('shop.Items', {
      GetItem: { request: Item, response: Item, handler: (r) => r },
      WatchItems: {
        kind: 'server-stream',
        request: Item,
        response: Item,
        async *handler(r) {
          yield r;
        }
      }
    });
    const echo = defineService('Echo', {
      Ping: { request: Meta, response: Meta, handler: (r) => r }
    });

    const plugin = grpc({
      port: 0,
      host: '127.0.0.1',
      services: [items],
      health: true,
      reflection: true
    });
    const app = new BareJS().use(plugin);
    const httpHandle = await app.listen(0, '127.0.0.1');
    const client = http2.connect(`http://127.0.0.1:${plugin.port}`);

    try {
      // plugin.toProto() excludes built-in health/reflection services
      const protoText = plugin.toProto();
      expect(protoText).toContain('package shop;');
      expect(protoText).toContain('service Items');
      expect(protoText).not.toContain('grpc.health.v1');
      expect(protoText).not.toContain('ServerReflection');

      const replies = await reflectExchange(client, '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo', [
        { host: 'localhost', list_services: '' },
        { host: 'localhost', file_containing_symbol: '.shop.Items' },
        { host: 'localhost', file_containing_symbol: 'shop.Items.WatchItems' },
        { host: 'localhost', file_by_filename: 'shop/items.proto' },
        { host: 'localhost', file_by_filename: 'shop.proto' },
        { host: 'localhost', file_containing_symbol: 'nope.Missing' },
        { host: 'localhost', all_extension_numbers_of_type: '.shop.Item' },
        { host: 'localhost' }
      ]);

      const listed = replies[0]!.list_services_response.service.map((s: any) => s.name);
      expect(listed).toContain('shop.Items');
      expect(listed).toContain('grpc.health.v1.Health');
      expect(listed).toContain('grpc.reflection.v1.ServerReflection');
      expect(listed).toContain('grpc.reflection.v1alpha.ServerReflection');

      const fdp = FileDescriptorProto.decode(replies[1]!.file_descriptor_response.file_descriptor_proto[0]!);
      expect(fdp.package).toBe('shop');
      expect(fdp.syntax).toBe('proto3');
      expect(fdp.service[0]!.name).toBe('Items');
      const watchMethod = fdp.service[0]!.method.find((m: any) => m.name === 'WatchItems');
      expect(watchMethod?.server_streaming).toBe(true);
      expect(watchMethod?.input_type).toBe('.shop.Item');

      const itemMsg = fdp.message_type.find((m: any) => m.name === 'Item')!;
      const labelField = itemMsg.field.find((f: any) => f.name === 'label')!;
      expect(labelField.proto3_optional).toBe(true);
      expect(labelField.oneof_index).toBe(0);
      expect(itemMsg.oneof_decl[0]!.name).toBe('_label');
      const attrsField = itemMsg.field.find((f: any) => f.name === 'attrs')!;
      expect(attrsField.label).toBe(3); // LABEL_REPEATED
      expect(attrsField.type_name).toBe('.shop.Item.AttrsEntry');
      expect(itemMsg.nested_type[0]!.options?.map_entry).toBe(true);
      expect(fdp.enum_type[0]!.options?.allow_alias).toBe(true);

      // Method symbol lookup returns same descriptor
      expect(replies[2]!.file_descriptor_response.file_descriptor_proto.length).toBe(1);
      // Missing file returns NOT_FOUND
      expect(replies[3]!.error_response.error_code).toBe(GrpcStatus.NOT_FOUND);
      // Exact file name returns descriptor
      expect(replies[4]!.file_descriptor_response.file_descriptor_proto.length).toBe(1);
      // Missing symbol returns NOT_FOUND
      expect(replies[5]!.error_response.error_code).toBe(GrpcStatus.NOT_FOUND);
      // Extensions return empty array
      expect(replies[6]!.all_extension_numbers_response.extension_number).toEqual([]);
      // Empty request returns INVALID_ARGUMENT
      expect(replies[7]!.error_response.error_code).toBe(GrpcStatus.INVALID_ARGUMENT);

      // v1alpha works too
      const alphaReplies = await reflectExchange(
        client,
        '/grpc.reflection.v1alpha.ServerReflection/ServerReflectionInfo',
        [{ host: '', list_services: '' }]
      );
      expect(alphaReplies[0]!.list_services_response.service.length).toBeGreaterThanOrEqual(4);
    } finally {
      client.close();
      await app.stop(true);
      await httpHandle.stop?.();
    }

    // Standalone createGrpcReflection() works with un-packaged services
    const refl = createGrpcReflection([echo]);
    const srv = createGrpcServer().service(refl.name, refl.methods).service(echo.name, echo.methods);
    const h2 = await srv.listen(0, { host: '127.0.0.1' });
    const c2 = http2.connect(`http://127.0.0.1:${h2.port}`);
    try {
      const r = await reflectExchange(c2, '/grpc.reflection.v1.ServerReflection/ServerReflectionInfo', [
        { host: '', file_containing_symbol: 'Echo' }
      ]);
      const d = FileDescriptorProto.decode(r[0]!.file_descriptor_response.file_descriptor_proto[0]!);
      expect(d.name).toBe('default.proto');
      expect(d.service[0]!.name).toBe('Echo');
    } finally {
      c2.close();
      await h2.stop(0);
    }
  });

  it('runs BareJS auth middleware before health and reflection calls', async () => {
    const secret = 'health-reflection-auth-secret-0123456789';
    const token = await createToken({ sub: 'probe' }, secret);
    const Req = proto.message({ id: proto.int32(1) }, 'Req');
    const svc = defineService('sec.Api', {
      Get: { request: Req, response: Req, handler: (r) => r }
    });
    const plugin = grpc({ port: 0, host: '127.0.0.1', services: [svc], health: true, reflection: true });
    const app = new BareJS().use(bareAuth({ secret })).use(plugin);
    await app.listen(0, '127.0.0.1');
    const client = http2.connect(`http://127.0.0.1:${plugin.port}`);

    try {
      const unauthHealth = await unaryCall(client, '/grpc.health.v1.Health/Check', HealthCheckRequest.encode({ service: '' }));
      expect(unauthHealth.status).toBe(String(GrpcStatus.UNAUTHENTICATED));

      const authHealth = await unaryCall(
        client,
        '/grpc.health.v1.Health/Check',
        HealthCheckRequest.encode({ service: '' }),
        { authorization: `Bearer ${token}` }
      );
      expect(authHealth.status).toBe('0');
    } finally {
      client.close();
      await app.stop(true);
    }
  });
});
