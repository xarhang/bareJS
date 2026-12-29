import type { GrpcService } from './plugin';
import { proto, type ProtoCodec, type ProtoFieldDef, type ProtoServiceLike } from './proto';
import type { GrpcContext, GrpcServiceDefinition } from './server';
import { GrpcStatus } from './status';

/** Options for `createGrpcReflection()`. */
export interface GrpcReflectionOptions {
  /** Reflection service version to expose (default: `'v1'`). */
  version?: 'v1' | 'v1alpha';
}

/** Internal provider shape allowing `GrpcServer` to keep descriptors cached across calls. */
export interface ReflectionSourceProvider {
  (): { services: Record<string, GrpcServiceDefinition>; version: number };
}

// google.protobuf.FieldDescriptorProto.Type values
const FIELD_TYPE: Record<string, number> = {
  double: 1,
  float: 2,
  int64: 3,
  uint64: 4,
  int32: 5,
  fixed64: 6,
  fixed32: 7,
  bool: 8,
  string: 9,
  message: 11,
  bytes: 12,
  uint32: 13,
  enum: 14,
  sfixed32: 15,
  sfixed64: 16,
  sint32: 17,
  sint64: 18
};

const LABEL_OPTIONAL = 1;
const LABEL_REPEATED = 3;

// Proto3 wire codecs matching google/protobuf/descriptor.proto
const EnumValueDescriptorProto = proto.message(
  {
    name: proto.string(1),
    number: proto.optional(proto.int32(2))
  },
  'EnumValueDescriptorProto'
);

const EnumOptions = proto.message(
  {
    allow_alias: proto.optional(proto.bool(2))
  },
  'EnumOptions'
);

const EnumDescriptorProto = proto.message(
  {
    name: proto.string(1),
    value: proto.repeated(proto.nested(2, EnumValueDescriptorProto)),
    options: proto.optional(proto.nested(3, EnumOptions))
  },
  'EnumDescriptorProto'
);

const MessageOptions = proto.message(
  {
    map_entry: proto.optional(proto.bool(7))
  },
  'MessageOptions'
);

const OneofDescriptorProto = proto.message(
  {
    name: proto.string(1)
  },
  'OneofDescriptorProto'
);

const FieldDescriptorProto = proto.message(
  {
    name: proto.string(1),
    number: proto.optional(proto.int32(3)),
    label: proto.optional(proto.int32(4)),
    type: proto.optional(proto.int32(5)),
    type_name: proto.optional(proto.string(6)),
    oneof_index: proto.optional(proto.int32(9)),
    json_name: proto.optional(proto.string(10)),
    proto3_optional: proto.optional(proto.bool(17))
  },
  'FieldDescriptorProto'
);

// Non-recursive nested message codec for synthetic proto3 map entry messages
const MapEntryDescriptorProto = proto.message(
  {
    name: proto.string(1),
    field: proto.repeated(proto.nested(2, FieldDescriptorProto)),
    options: proto.optional(proto.nested(7, MessageOptions))
  },
  'MapEntryDescriptorProto'
);

const DescriptorProto = proto.message(
  {
    name: proto.string(1),
    field: proto.repeated(proto.nested(2, FieldDescriptorProto)),
    nested_type: proto.repeated(proto.nested(3, MapEntryDescriptorProto)),
    options: proto.optional(proto.nested(7, MessageOptions)),
    oneof_decl: proto.repeated(proto.nested(8, OneofDescriptorProto))
  },
  'DescriptorProto'
);

const MethodDescriptorProto = proto.message(
  {
    name: proto.string(1),
    input_type: proto.string(2),
    output_type: proto.string(3),
    client_streaming: proto.optional(proto.bool(5)),
    server_streaming: proto.optional(proto.bool(6))
  },
  'MethodDescriptorProto'
);

const ServiceDescriptorProto = proto.message(
  {
    name: proto.string(1),
    method: proto.repeated(proto.nested(2, MethodDescriptorProto))
  },
  'ServiceDescriptorProto'
);

const FileDescriptorProto = proto.message(
  {
    name: proto.string(1),
    package: proto.optional(proto.string(2)),
    dependency: proto.repeated(proto.string(3)),
    message_type: proto.repeated(proto.nested(4, DescriptorProto)),
    enum_type: proto.repeated(proto.nested(5, EnumDescriptorProto)),
    service: proto.repeated(proto.nested(6, ServiceDescriptorProto)),
    syntax: proto.optional(proto.string(12))
  },
  'FileDescriptorProto'
);

// Identical wire format for grpc.reflection.v1 and grpc.reflection.v1alpha
const ExtensionRequest = proto.message(
  {
    containing_type: proto.string(1),
    extension_number: proto.int32(2)
  },
  'ExtensionRequest'
);

const ServerReflectionRequest = proto.message(
  {
    host: proto.string(1),
    file_by_filename: proto.optional(proto.string(3)),
    file_containing_symbol: proto.optional(proto.string(4)),
    file_containing_extension: proto.optional(proto.nested(5, ExtensionRequest)),
    all_extension_numbers_of_type: proto.optional(proto.string(6)),
    list_services: proto.optional(proto.string(7))
  },
  'ServerReflectionRequest'
);

const FileDescriptorResponse = proto.message(
  {
    file_descriptor_proto: proto.repeated(proto.bytes(1))
  },
  'FileDescriptorResponse'
);

const ExtensionNumberResponse = proto.message(
  {
    base_type_name: proto.string(1),
    extension_number: proto.repeated(proto.int32(2))
  },
  'ExtensionNumberResponse'
);

const ServiceResponse = proto.message(
  {
    name: proto.string(1)
  },
  'ServiceResponse'
);

const ListServiceResponse = proto.message(
  {
    service: proto.repeated(proto.nested(1, ServiceResponse))
  },
  'ListServiceResponse'
);

const ErrorResponse = proto.message(
  {
    error_code: proto.int32(1),
    error_message: proto.string(2)
  },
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

function toProtoIdent(name: string, fallback: string): string {
  const safe = name.replace(/[^A-Za-z0-9_]/g, '_') || fallback;
  return /^[0-9]/.test(safe) ? `_${safe}` : safe;
}

function jsonFieldName(name: string): string {
  return name.replace(/_+(.?)/g, (_, next: string) => next.toUpperCase());
}

function pascalCase(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join('') || 'Map';
}

function shortEnumValue(name: string, enumName: string): string {
  const short = name.replace(/_/g, '').toLowerCase();
  const prefix = enumName.replace(/_/g, '').toLowerCase();
  return short.startsWith(prefix) && short.length > prefix.length ? short.slice(prefix.length) : short;
}

function qualify(pkg: string, name: string): string {
  return pkg ? `.${pkg}.${name}` : `.${name}`;
}

interface ReflectionIndex {
  serviceNames: string[];
  filesByName: Map<string, Uint8Array>;
  filesBySymbol: Map<string, Uint8Array>;
}

function buildReflectionIndex(entries: Array<[string, ProtoServiceLike]>): ReflectionIndex {
  const byPkg = new Map<string, Array<{ svcName: string; shortName: string; svc: ProtoServiceLike }>>();
  const serviceNames: string[] = [];

  for (const [svcName, svc] of entries) {
    serviceNames.push(svcName);
    const lastDot = svcName.lastIndexOf('.');
    const pkg = lastDot === -1 ? '' : svcName.slice(0, lastDot);
    const shortName = lastDot === -1 ? svcName : svcName.slice(lastDot + 1);
    let group = byPkg.get(pkg);
    if (!group) {
      group = [];
      byPkg.set(pkg, group);
    }
    group.push({ svcName, shortName, svc });
  }

  const filesByName = new Map<string, Uint8Array>();
  const filesBySymbol = new Map<string, Uint8Array>();

  for (const [pkg, group] of byPkg.entries()) {
    const fileName = pkg ? `${pkg.replace(/\./g, '/')}.proto` : 'default.proto';
    const messageNames = new Map<ProtoCodec<any>, string>();
    const messageOrder: ProtoCodec<any>[] = [];
    const enumNames = new Map<object, string>();
    const enumDefs = new Map<string, Record<string, number>>();
    const takenNames = new Set<string>(group.map((s) => s.shortName));
    let autoIndex = 1;

    const ensureMessage = (codec: ProtoCodec<any>, hint?: string): string => {
      const existing = messageNames.get(codec);
      if (existing) return existing;
      const raw = codec.name || hint || `Message${autoIndex++}`;
      const safe = toProtoIdent(raw, 'Message');
      let finalName = safe;
      while (takenNames.has(finalName)) {
        finalName = `${safe}_${autoIndex++}`;
      }
      messageNames.set(codec, finalName);
      takenNames.add(finalName);
      messageOrder.push(codec);
      if (codec.fields) {
        for (const field of Object.values(codec.fields)) {
          const inner = field.kind === 'optional' ? field.inner! : field;
          if (inner.kind === 'message' && inner.messageCodec) {
            ensureMessage(inner.messageCodec);
          } else if (inner.kind === 'repeated' && inner.inner?.kind === 'message' && inner.inner.messageCodec) {
            ensureMessage(inner.inner.messageCodec);
          } else if (inner.kind === 'map' && inner.valueField?.kind === 'message' && inner.valueField.messageCodec) {
            ensureMessage(inner.valueField.messageCodec);
          }
        }
      }
      return finalName;
    };

    const ensureEnum = (field: ProtoFieldDef<any>): string => {
      const values = field.enumValues ?? {};
      const key = field.enumSource ?? values;
      const existing = enumNames.get(key);
      if (existing) return existing;
      let enumName = `Enum_${field.fieldNumber}`;
      let idx = 2;
      while (takenNames.has(enumName)) {
        enumName = `Enum_${field.fieldNumber}_${idx++}`;
      }
      enumNames.set(key, enumName);
      enumDefs.set(enumName, values);
      takenNames.add(enumName);
      return enumName;
    };

    for (const { svc } of group) {
      for (const [methodName, spec] of Object.entries(svc)) {
        ensureMessage(spec.request, `${methodName}Request`);
        ensureMessage(spec.response, `${methodName}Reply`);
      }
    }

    const describeScalarOrRef = (
      field: ProtoFieldDef<any>
    ): { type: number; type_name?: string } => {
      if (field.kind === 'message') {
        const refName = messageNames.get(field.messageCodec!);
        if (!refName) return { type: FIELD_TYPE.bytes! };
        return { type: FIELD_TYPE.message!, type_name: qualify(pkg, refName) };
      }
      if (field.kind === 'enum') {
        const enumName = ensureEnum(field);
        return { type: FIELD_TYPE.enum!, type_name: qualify(pkg, enumName) };
      }
      return { type: FIELD_TYPE[field.kind] ?? FIELD_TYPE.bytes! };
    };

    const messageTypes: Array<{
      name: string;
      field: Array<any>;
      nested_type: Array<any>;
      oneof_decl: Array<{ name: string }>;
    }> = [];
    for (const codec of messageOrder) {
      const msgName = messageNames.get(codec)!;
      const fields: Array<any> = [];
      const nestedTypes: Array<any> = [];
      const oneofDecls: Array<{ name: string }> = [];
      const usedJsonNames = new Set<string>();
      const usedPropNames = new Set<string>();
      const usedNestedNames = new Set<string>();

      const rawFields = codec.fields ? Object.entries(codec.fields) : [];
      for (const [ownName] of rawFields) {
        usedPropNames.add(toProtoIdent(ownName, 'field'));
      }

      for (const [ownName, field] of rawFields) {
        const baseName = toProtoIdent(ownName, 'field');
        let propName = baseName;
        while (usedJsonNames.has(jsonFieldName(propName))) propName += `_${field.fieldNumber}`;
        const jName = jsonFieldName(propName);
        usedJsonNames.add(jName);
        usedPropNames.add(propName);

        if (field.kind === 'optional') {
          const inner = field.inner!;
          const ref = describeScalarOrRef(inner);
          const oneofIndex = oneofDecls.length;
          let oneofName = `_${propName}`;
          while (usedPropNames.has(oneofName)) oneofName += '_';
          usedPropNames.add(oneofName);
          oneofDecls.push({ name: oneofName });
          fields.push({
            name: propName,
            number: field.fieldNumber,
            label: LABEL_OPTIONAL,
            type: ref.type,
            ...(ref.type_name !== undefined ? { type_name: ref.type_name } : {}),
            oneof_index: oneofIndex,
            json_name: jName,
            proto3_optional: true
          });
        } else if (field.kind === 'repeated') {
          const inner = field.inner!;
          const ref = describeScalarOrRef(inner);
          fields.push({
            name: propName,
            number: field.fieldNumber,
            label: LABEL_REPEATED,
            type: ref.type,
            ...(ref.type_name !== undefined ? { type_name: ref.type_name } : {}),
            json_name: jName
          });
        } else if (field.kind === 'map') {
          let entryName = `${pascalCase(propName)}Entry`;
          let eIdx = 2;
          while (usedNestedNames.has(entryName) || takenNames.has(entryName)) {
            entryName = `${pascalCase(propName)}Entry${eIdx++}`;
          }
          usedNestedNames.add(entryName);

          const keyRef = describeScalarOrRef(field.keyField!);
          const valRef = describeScalarOrRef(field.valueField!);
          nestedTypes.push({
            name: entryName,
            field: [
              {
                name: 'key',
                number: 1,
                label: LABEL_OPTIONAL,
                type: keyRef.type,
                ...(keyRef.type_name !== undefined ? { type_name: keyRef.type_name } : {}),
                json_name: 'key'
              },
              {
                name: 'value',
                number: 2,
                label: LABEL_OPTIONAL,
                type: valRef.type,
                ...(valRef.type_name !== undefined ? { type_name: valRef.type_name } : {}),
                json_name: 'value'
              }
            ],
            options: { map_entry: true }
          });

          fields.push({
            name: propName,
            number: field.fieldNumber,
            label: LABEL_REPEATED,
            type: FIELD_TYPE.message!,
            type_name: qualify(pkg, `${msgName}.${entryName}`),
            json_name: jName
          });
        } else {
          const ref = describeScalarOrRef(field);
          fields.push({
            name: propName,
            number: field.fieldNumber,
            label: LABEL_OPTIONAL,
            type: ref.type,
            ...(ref.type_name !== undefined ? { type_name: ref.type_name } : {}),
            json_name: jName
          });
        }
      }

      messageTypes.push({
        name: msgName,
        field: fields,
        nested_type: nestedTypes,
        oneof_decl: oneofDecls
      });
    }

    const enumTypes: Array<{
      name: string;
      value: Array<{ name: string; number: number }>;
      options?: { allow_alias?: boolean };
    }> = [];
    for (const [enumName, rawValues] of enumDefs.entries()) {
      const numEntries = Object.entries(rawValues).filter(([, v]) => typeof v === 'number');
      const seenNums = new Set<number>();
      let hasAlias = false;
      for (const [, v] of numEntries) {
        if (seenNums.has(v)) {
          hasAlias = true;
          break;
        }
        seenNums.add(v);
      }
      const shortValues = new Map<string, number>();
      const values: Array<{ name: string; number: number }> = [];
      for (const [k, v] of numEntries) {
        const baseName = toProtoIdent(k, 'VALUE');
        const prefixed = `${enumName.toUpperCase()}_${baseName}`;
        let emitName = baseName;
        let suffix = 1;
        while (takenNames.has(emitName) || (shortValues.get(shortEnumValue(emitName, enumName)) ?? v) !== v) {
          emitName = suffix === 1 ? prefixed : `${prefixed}_${suffix}`;
          suffix++;
        }
        takenNames.add(emitName);
        shortValues.set(shortEnumValue(emitName, enumName), v);
        values.push({ name: emitName, number: v });
      }
      enumTypes.push({
        name: enumName,
        value: values,
        ...(hasAlias ? { options: { allow_alias: true } } : {})
      });
    }

    const serviceTypes = group.map(({ shortName, svc }) => ({
      name: shortName,
      method: Object.entries(svc).map(([methodName, spec]) => {
        const kind = spec.kind ?? 'unary';
        const isClientStream = kind === 'client-stream' || kind === 'bidi-stream';
        const isServerStream = kind === 'server-stream' || kind === 'bidi-stream';
        return {
          name: methodName,
          input_type: qualify(pkg, messageNames.get(spec.request)!),
          output_type: qualify(pkg, messageNames.get(spec.response)!),
          ...(isClientStream ? { client_streaming: true } : {}),
          ...(isServerStream ? { server_streaming: true } : {})
        };
      })
    }));

    const fileBytes = FileDescriptorProto.encode({
      name: fileName,
      ...(pkg ? { package: pkg } : {}),
      dependency: [],
      message_type: messageTypes,
      enum_type: enumTypes,
      service: serviceTypes,
      syntax: 'proto3'
    });

    filesByName.set(fileName, fileBytes);
    for (const { svcName, svc } of group) {
      filesBySymbol.set(svcName, fileBytes);
      for (const methodName of Object.keys(svc)) {
        filesBySymbol.set(`${svcName}.${methodName}`, fileBytes);
      }
    }
    for (const msgName of messageNames.values()) {
      filesBySymbol.set(pkg ? `${pkg}.${msgName}` : msgName, fileBytes);
    }
    for (const enumName of enumDefs.keys()) {
      filesBySymbol.set(pkg ? `${pkg}.${enumName}` : enumName, fileBytes);
    }
  }

  return { serviceNames, filesByName, filesBySymbol };
}

function normalizeEntries(
  input: ReadonlyArray<GrpcService> | Record<string, GrpcServiceDefinition> | Record<string, ProtoServiceLike>
): Array<[string, ProtoServiceLike]> {
  if (Array.isArray(input)) {
    return input.map((s) => [s.name, s.methods as unknown as ProtoServiceLike]);
  }
  return Object.entries(input) as Array<[string, ProtoServiceLike]>;
}

/**
 * Creates a standard `grpc.reflection.v1.ServerReflection` (or `v1alpha`) service
 * that serves `google.protobuf.FileDescriptorProto` descriptors derived from your TypeScript codecs.
 */
export function createGrpcReflection(
  services: ReadonlyArray<GrpcService> | Record<string, GrpcServiceDefinition> | ReflectionSourceProvider,
  options: GrpcReflectionOptions = {}
): GrpcService {
  const version = options.version ?? 'v1';
  if (version !== 'v1' && version !== 'v1alpha') {
    throw new RangeError(`[BareJS gRPC] Reflection version must be 'v1' or 'v1alpha' (got ${String(version)})`);
  }

  const serviceName =
    version === 'v1alpha'
      ? 'grpc.reflection.v1alpha.ServerReflection'
      : 'grpc.reflection.v1.ServerReflection';

  let cachedVersion = -1;
  let cachedIndex: ReflectionIndex | undefined;
  const staticEntries = typeof services === 'function' ? undefined : normalizeEntries(services);

  const getIndex = (): ReflectionIndex => {
    if (typeof services === 'function') {
      const snap = services();
      if (!cachedIndex || snap.version !== cachedVersion) {
        cachedIndex = buildReflectionIndex(normalizeEntries(snap.services));
        cachedVersion = snap.version;
      }
      return cachedIndex;
    }
    if (!cachedIndex) {
      cachedIndex = buildReflectionIndex(staticEntries!);
    }
    return cachedIndex;
  };

  const methods: GrpcServiceDefinition = {
    ServerReflectionInfo: {
      kind: 'bidi-stream',
      request: ServerReflectionRequest,
      response: ServerReflectionResponse,
      async *handler(input: AsyncIterable<any>, ctx: GrpcContext) {
        const defaultHost = String(ctx.metadata[':authority'] ?? '');
        for await (const req of input) {
          const index = getIndex();
          const validHost = req.host || defaultHost;
          const base = {
            valid_host: validHost,
            original_request: req
          };

          if (req.list_services !== undefined) {
            yield {
              ...base,
              list_services_response: {
                service: index.serviceNames.map((name) => ({ name }))
              }
            };
          } else if (req.file_by_filename !== undefined) {
            const bytes = index.filesByName.get(req.file_by_filename);
            if (bytes) {
              yield {
                ...base,
                file_descriptor_response: { file_descriptor_proto: [bytes] }
              };
            } else {
              yield {
                ...base,
                error_response: {
                  error_code: GrpcStatus.NOT_FOUND,
                  error_message: `File not found: ${req.file_by_filename}`
                }
              };
            }
          } else if (req.file_containing_symbol !== undefined) {
            const sym = req.file_containing_symbol.startsWith('.')
              ? req.file_containing_symbol.slice(1)
              : req.file_containing_symbol;
            const bytes = index.filesBySymbol.get(sym);
            if (bytes) {
              yield {
                ...base,
                file_descriptor_response: { file_descriptor_proto: [bytes] }
              };
            } else {
              yield {
                ...base,
                error_response: {
                  error_code: GrpcStatus.NOT_FOUND,
                  error_message: `Symbol not found: ${req.file_containing_symbol}`
                }
              };
            }
          } else if (req.all_extension_numbers_of_type !== undefined) {
            yield {
              ...base,
              all_extension_numbers_response: {
                base_type_name: req.all_extension_numbers_of_type,
                extension_number: []
              }
            };
          } else if (req.file_containing_extension !== undefined) {
            yield {
              ...base,
              error_response: {
                error_code: GrpcStatus.NOT_FOUND,
                error_message: 'Extensions are not supported in proto3'
              }
            };
          } else {
            yield {
              ...base,
              error_response: {
                error_code: GrpcStatus.INVALID_ARGUMENT,
                error_message: 'Empty reflection request'
              }
            };
          }
        }
      }
    }
  };

  return { name: serviceName, methods };
}
