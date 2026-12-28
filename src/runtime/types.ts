import type { LazyRequest } from '../core/lazy-request';
import type { WebSocketRouteHandler, WsUpgradeAuthorizer } from '../core/ws-match';

/** Configuration and type contract for `ServeTlsOptions`. */
export interface ServeTlsOptions {
  /** Path to TLS private key file, or PEM string/bytes (Bun & Node https) */
  key?: string | Uint8Array;
  /** Path to TLS certificate file, or PEM string/bytes (Bun & Node https) */
  cert?: string | Uint8Array;
  /** Optional key file path alias (uWebSockets.js parity) */
  keyFileName?: string;
  /** Optional cert file path alias (uWebSockets.js parity) */
  certFileName?: string;
  /** Optional passphrase for encrypted private key */
  passphrase?: string;
  /** Optional CA certificate file path or PEM bytes */
  ca?: string | Uint8Array;
}

/** Configuration and type contract for `ServeOptions`. */
export interface ServeOptions {
  port: number;
  hostname: string;
  reusePort: boolean;
  maxRequestBodySize: number;
  fetch: (req: Request, peerIp?: string) => Response | Promise<Response>;
  /** Gives the app's `fetch` while it also takes a `LazyRequest`, otherwise `null`. Used on Node.js. */
  lazyFetch?: () => ((req: LazyRequest, peerIp?: string) => Response | Promise<Response>) | null;
  routes?: Record<string, any>;
  engine?: 'auto' | 'http' | 'uws';
  /** Something else also answers on the port (gRPC with `samePort`). On Bun it listens there, and the server inside only. */
  sharesPort?: boolean;
  tls?: ServeTlsOptions;
  /** Enable HTTP/2 (supported by Bun 1.5+) */
  http2?: boolean;
  /** Enable HTTP/3 over QUIC (supported by Bun 1.5+ with TLS) */
  http3?: boolean;
  /** Idle connection timeout in seconds (forwarded to runtime server when supported) */
  idleTimeout?: number;
  /** Maximum WebSocket message payload length in bytes (uWebSockets.js; default 16 MiB) */
  wsMaxPayloadLength?: number;
  uwsRoutes?: any[];
  ws?: {
    /** Runs middleware, origin and schema checks before an upgrade (defaults to origin and schema checks). */
    authorize?: WsUpgradeAuthorizer;
    routes: Map<string, WebSocketRouteHandler>;
    adapter: {
      open(ws: any): void;
      message(ws: any, msg: any): void;
      close(ws: any, code: any, reason: any): void;
      drain(ws: any): void;
    };
  };
}

/** Configuration and type contract for `ServerHandle`. */
export interface ServerHandle {
  stop(closeActiveConnections?: boolean): void | Promise<void>;
  /** Sends every request through `fetch` from now on, instead of the routes matched by the server. */
  dropRoutes?(): void;
  port: number;
  /** Underlying runtime server instance (e.g. Bun Server or node:http Server) */
  raw: any;
}

/** Configuration and type contract for `RuntimeFileHandle`. */
export interface RuntimeFileHandle {
  readonly type: string;
  /** The whole file. `size` is its known length in bytes, so a driver may read a small file at once. */
  full(size?: number): any;
  slice(start: number, endExclusive: number): any;
}

/** Configuration and type contract for `RuntimePasswordConfig`. */
export interface RuntimePasswordConfig {
  algorithm: 'argon2id' | 'bcrypt';
  memoryCost: number;
  timeCost: number;
}

/** Configuration and type contract for `RuntimeDriver`. */
export interface RuntimeDriver {
  readonly name: 'bun' | 'node';
  serve(opts: ServeOptions): ServerHandle;
  gzip(data: Uint8Array, level: number): Uint8Array;
  zstd?: (data: Uint8Array) => Uint8Array;
  openFile(path: string): RuntimeFileHandle;
  password: {
    hash(data: string, cfg: RuntimePasswordConfig): Promise<string>;
    verify(data: string, hash: string): Promise<boolean>;
  };
}
