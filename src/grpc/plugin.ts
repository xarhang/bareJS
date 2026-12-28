import { readFileSync } from 'node:fs';
import type http2 from 'node:http2';
import type { HeaderBlock } from './hpack';
import type { ProtoServiceLike } from './proto';
import type { ServeTlsOptions } from '../runtime/types';
import type { SharedHost } from './share';
import {
  assertGrpcRuntime,
  createServer,
  type GrpcAuthorizeRequest,
  type GrpcListeningServer,
  type GrpcServer,
  type GrpcServerInterceptor,
  type GrpcServerOptions,
  type GrpcServiceDefinition,
  type GrpcTlsOptions,
  type PluginGrpcServer
} from './server';
import type { TransportTls } from './transport';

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
  port?: number;
  /**
   * Answers gRPC on the port of `app.listen()` instead of a port of its own (default: `false`). The address, `reusePort`
   * and TLS are then those of the app.
   */
  samePort?: boolean;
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

const AUTHORITY_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:.]+\])(?::\d{1,5})?$/;

/** What the middleware of the app sees of a call. The same for every call with the same headers. */
interface WebView {
  readonly url: string;
  /** Names and values in turn, as in `rawHeaders` of node:http. */
  readonly rawHeaders: string[];
}

/** Makes the address of a call in the app. The last one is kept, because a client mostly calls one method of one server. */
const createUrlMaker = (): ((asked: string, path: string, scheme: string) => { url: string; authority: string }) => {
  let last = { asked: '\n', path: '', scheme: '', url: '', authority: '' };
  return (asked, path, scheme) => {
    if (last.asked !== asked || last.path !== path || last.scheme !== scheme) {
      const authority = AUTHORITY_RE.test(asked) && URL.canParse(`${scheme}://${asked}/`) ? asked : '127.0.0.1';
      const url = new URL(`${scheme}://${authority}${path.startsWith('/') ? path : `/${path}`}`).href;
      last = { asked, path, scheme, url, authority };
    }
    return last;
  };
};

function toWebView({ headers, path, scheme }: GrpcAuthorizeRequest, makeUrl: ReturnType<typeof createUrlMaker>): WebView {
  const { url, authority } = makeUrl(headers[':authority'] ?? headers.host ?? '', path, scheme);
  // As in every other request: `host` says which address the client has called
  const rawHeaders = ['host', authority];
  for (const key in headers) {
    if (key.charCodeAt(0) === 58 || key === 'host') continue;
    const value = headers[key]!;
    if (typeof value === 'string') rawHeaders.push(key, value);
    else for (const one of value) rawHeaders.push(key, one);
  }
  return { url, rawHeaders };
}

/** What `app.listen()` says about its server. */
type AppHost = Omit<SharedHost, 'tls'> & { readonly tls: ServeTlsOptions | undefined };

const toPem = (v: string | Uint8Array): string | Uint8Array =>
  typeof v === 'string' && !v.includes('-----BEGIN') ? readFileSync(v) : v;

/** The certificate of the app, whose options also take the path of a file. */
const toTransportTls = (tls: ServeTlsOptions): TransportTls => ({
  key: toPem((tls.keyFileName ?? tls.key)!),
  cert: toPem((tls.certFileName ?? tls.cert)!),
  ...(tls.passphrase ? { passphrase: tls.passphrase } : {}),
  ...(tls.ca ? { ca: toPem(tls.ca) } : {})
});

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
  const samePort = options.samePort === true;
  if (samePort) {
    for (const name of ['port', 'host', 'reusePort', 'tls'] as const) {
      if (options[name] !== undefined) {
        throw new TypeError(`[BareJS gRPC] \`${name}\` cannot be set together with \`samePort\`. Give it to app.listen().`);
      }
    }
    if (typeof (globalThis as any).Deno !== 'undefined') {
      throw new Error('[BareJS gRPC] `samePort` needs Node.js or Bun.');
    }
  } else if (!Number.isInteger(options.port) || options.port! < 0 || options.port! > 65535) {
    throw new RangeError(`[BareJS gRPC] port must be an integer in 0..65535 (got ${options.port})`);
  }

  const serviceList = normalizeServices(options.services);
  const drainTimeoutMs = options.drainTimeoutMs ?? 5000;
  let listening: GrpcListeningServer | undefined;
  let activeServer: GrpcServer | undefined;

  /** Header blocks live as long as their connection remembers them. */
  const views = new WeakMap<HeaderBlock, WebView>();
  const makeUrl = createUrlMaker();

  const buildServer = (app?: any, gate?: any, hasGate?: () => boolean): PluginGrpcServer => {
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
            authorize: async (call: GrpcAuthorizeRequest, block: HeaderBlock) => {
              let view = views.get(block);
              if (view === undefined) views.set(block, (view = toWebView(call, makeUrl)));
              const res = await app._authorizeGrpc(gate, view, call.peerIp);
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
    seed: `${options.host ?? ''}:${samePort ? 'same' : options.port}:${serviceList.map((s) => s.name).join(',')}`,
    get port(): number | undefined {
      return listening?.port;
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

      if (samePort) {
        app._shareWithCompanion((host: AppHost) => {
          const handle = server.share({ ...host, tls: host.tls && toTransportTls(host.tls) });
          listening = handle;
          return { stop: (closeActiveConnections = false) => handle.stop(closeActiveConnections ? 0 : drainTimeoutMs) };
        });
        return;
      }

      app._registerCompanion(({ hostname, reusePort }: { hostname: string; reusePort: boolean }) => {
        let own: GrpcListeningServer | undefined;
        let stopRequested: number | undefined;

        const ready = server
          .listen(options.port!, {
            host: options.host ?? hostname,
            reusePort: options.reusePort ?? reusePort,
            tls: options.tls
          })
          .then(async (handle) => {
            own = listening = handle;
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
            if (own) {
              await own.stop(timeoutMs);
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
