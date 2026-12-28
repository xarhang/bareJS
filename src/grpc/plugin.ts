import type http2 from 'node:http2';
import type { ProtoServiceLike } from './proto';
import {
  assertGrpcRuntime,
  createServer,
  type GrpcListeningServer,
  type GrpcServer,
  type GrpcServerInterceptor,
  type GrpcServerOptions,
  type GrpcServiceDefinition,
  type GrpcTlsOptions
} from './server';

/** A named gRPC service definition created by `defineService()`. */
export interface GrpcService {
  readonly name: string;
  readonly methods: GrpcServiceDefinition;
}

/** Declares a named gRPC service definition for `grpc({ services: [...] })`. */
export function defineService(name: string, methods: GrpcServiceDefinition): GrpcService {
  if (!name || typeof name !== 'string') {
    throw new TypeError('[BareJS gRPC] Service name must be a non-empty string');
  }
  if (!methods || typeof methods !== 'object') {
    throw new TypeError(`[BareJS gRPC] Service "${name}" methods must be an object`);
  }
  return { name, methods };
}

/** Options for the `grpc()` BareJS plugin. */
export interface GrpcPluginOptions extends Omit<GrpcServerOptions, 'authorize' | 'shutdownSignal'> {
  /** Dedicated TCP port for the HTTP/2 gRPC server. Use `0` for an ephemeral port in tests. */
  port: number;
  /** Services registered on the gRPC server (`defineService(...)[]` or `{ ServiceName: methods }`). */
  services: ReadonlyArray<GrpcService> | Record<string, GrpcServiceDefinition>;
  /** Hostname or IP to bind (defaults to the host passed to `app.listen()`). */
  host?: string;
  /** Enable `SO_REUSEPORT` for multi-worker port sharing (defaults to `app.listen()` setting). */
  reusePort?: boolean;
  /** Optional TLS certificate and key configuration (`h2` ALPN). */
  tls?: GrpcTlsOptions;
  /** Optional gRPC-level interceptors run after BareJS middleware. */
  interceptors?: ReadonlyArray<GrpcServerInterceptor>;
}

/** Plugin object returned by `grpc()` and mounted with `app.use(grpc(...))`. */
export interface GrpcPlugin {
  readonly name: string;
  readonly seed: string;
  readonly port: number | undefined;
  readonly server: GrpcServer;
  install(app: any): void;
  toProto(packageName?: string): string;
}

function toWebHeaders(raw: http2.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith(':') || value === undefined) continue;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        try {
          headers.append(key, value[i]!);
        } catch {}
      }
    } else {
      try {
        headers.set(key, value);
      } catch {}
    }
  }
  return headers;
}

async function readErrorMessage(res: Response): Promise<string> {
  const contentType = res.headers.get('content-type') ?? '';
  try {
    if (contentType.includes('json')) {
      const json: any = await res.json();
      if (typeof json?.message === 'string') return json.message;
      if (typeof json?.error === 'string') return json.error;
    } else {
      const text = (await res.text()).trim();
      if (text) return text.slice(0, 256);
    }
  } catch {}
  return res.statusText || '';
}

function normalizeServices(
  input: ReadonlyArray<GrpcService> | Record<string, GrpcServiceDefinition>
): Array<GrpcService> {
  if (Array.isArray(input)) return [...input];
  return Object.entries(input).map(([name, methods]) => ({ name, methods }));
}

/**
 * BareJS plugin that runs a dedicated HTTP/2 gRPC server alongside `app.listen()`.
 * Middleware mounted before `app.use(grpc(...))` executes for every RPC call, forwarding
 * `ctx.user` and `ctx.store` values to gRPC handlers and mapping HTTP 401/403/429 rejections
 * to `UNAUTHENTICATED` / `PERMISSION_DENIED` / `RESOURCE_EXHAUSTED`.
 */
export function grpc(options: GrpcPluginOptions): GrpcPlugin {
  assertGrpcRuntime();
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    throw new RangeError(`[BareJS gRPC] port must be an integer in 0..65535 (got ${options.port})`);
  }

  const serviceList = normalizeServices(options.services);
  const drainTimeoutMs = options.drainTimeoutMs ?? 5000;
  let boundPort: number | undefined;
  let activeServer: GrpcServer | undefined;

  const buildServer = (app?: any, gate?: any, hasGate?: () => boolean): GrpcServer => {
    const server = createServer({
      maxMessageBytes: options.maxMessageBytes,
      maxDepth: options.maxDepth,
      maxConcurrentStreams: options.maxConcurrentStreams,
      maxSessionMemory: options.maxSessionMemory,
      maxHeaderListPairs: options.maxHeaderListPairs,
      maxHeaderListBytes: options.maxHeaderListBytes,
      maxRstPerSecond: options.maxRstPerSecond,
      defaultTimeoutMs: options.defaultTimeoutMs,
      drainTimeoutMs,
      ...(app ? { shutdownSignal: () => app.shutdownSignal } : {}),
      ...(app && gate
        ? {
            authorize: async ({ path, headers, peerIp, scheme }) => {
              const rawAuthority =
                typeof headers[':authority'] === 'string'
                  ? headers[':authority']
                  : typeof headers.host === 'string'
                    ? headers.host
                    : '';
              const authority =
                /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::\d{1,5})?$/.test(rawAuthority) &&
                URL.canParse(`${scheme}://${rawAuthority}/`)
                  ? rawAuthority
                  : '127.0.0.1';
              const safePath = path.startsWith('/') ? path : `/${path}`;
              const webHeaders = toWebHeaders(headers);
              // As in every other request: `host` says which address the client has called
              webHeaders.set('host', authority);
              const req = new Request(`${scheme}://${authority}${safePath}`, {
                method: 'POST',
                headers: webHeaders
              });
              const res = await app._authorizeGrpc(gate, req, peerIp);
              if (!res.ok) {
                const status = res.response.status;
                const message = status >= 500 ? 'Internal error' : await readErrorMessage(res.response);
                return { ok: false, status, message };
              }
              const state: Record<string, unknown> = {};
              if (res.data.store instanceof Map) {
                for (const [k, v] of res.data.store.entries()) {
                  if (typeof k === 'string' && k !== '__proto__' && k !== 'constructor' && k !== 'prototype') {
                    state[k] = v;
                  }
                }
              }
              return { ok: true, user: res.data.user, state };
            }
          }
        : {})
    }, hasGate);

    if (options.interceptors) {
      for (const interceptor of options.interceptors) {
        server.use(interceptor);
      }
    }
    for (const svc of serviceList) {
      server.service(svc.name, svc.methods);
    }
    return server;
  };

  // Pre-build for `toProto()` before `app.use(grpc(...))` or `app.listen()`
  const previewServices: Record<string, ProtoServiceLike> = Object.create(null) as Record<string, ProtoServiceLike>;
  for (const svc of serviceList) {
    previewServices[svc.name] = svc.methods as unknown as ProtoServiceLike;
  }
  const previewServer = buildServer();

  const plugin: GrpcPlugin = {
    name: 'barejs:grpc',
    seed: `${options.host ?? ''}:${options.port}:${serviceList.map((s) => s.name).join(',')}`,
    get port(): number | undefined {
      return boundPort;
    },
    get server(): GrpcServer {
      return activeServer ?? previewServer;
    },
    toProto(packageName?: string): string {
      return (activeServer ?? previewServer).toProto(packageName);
    },
    install(app: any): void {
      assertGrpcRuntime();
      if (typeof app._createGrpcGate !== 'function' || typeof app._registerCompanion !== 'function') {
        throw new Error(
          '[BareJS gRPC] app.use(grpc(...)) requires a full BareJS server instance (not barejs/edge).'
        );
      }
      const beforeMiddlewares = Array.isArray(app.groupMiddleware) ? [...app.groupMiddleware] : [];
      const gate = app._createGrpcGate(beforeMiddlewares);
      // Without middleware and hooks, the gate lets every call through
      const hasGate = (): boolean => beforeMiddlewares.length > 0 || app.requestHooks.length > 0;
      const server = buildServer(app, gate, hasGate);
      activeServer = server;

      app._registerCompanion(({ hostname, reusePort }: { hostname: string; reusePort: boolean }) => {
        let listening: GrpcListeningServer | undefined;
        let stopRequested: number | undefined;

        const ready = server
          .listen(options.port, {
            host: options.host ?? hostname,
            reusePort: options.reusePort ?? reusePort,
            tls: options.tls
          })
          .then(async (handle) => {
            listening = handle;
            boundPort = handle.port;
            if (stopRequested !== undefined) {
              await handle.stop(stopRequested);
            }
          });

        // Prevent unhandled rejection before listen()'s companion watcher attaches
        ready.catch(() => {});

        return {
          ready,
          async stop(closeActiveConnections = false): Promise<void> {
            const timeoutMs = closeActiveConnections ? 0 : drainTimeoutMs;
            stopRequested = timeoutMs;
            if (listening) {
              await listening.stop(timeoutMs);
            } else {
              await server.stop(timeoutMs);
            }
          }
        };
      });
    }
  };

  return plugin;
}
