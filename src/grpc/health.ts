import type { GrpcService } from './plugin';
import { proto } from './proto';
import type { GrpcContext, GrpcServiceDefinition } from './server';
import { GrpcError, GrpcStatus } from './status';

/** Standard `grpc.health.v1.HealthCheckResponse.ServingStatus` values. */
export const GrpcHealthStatus = {
  UNKNOWN: 0,
  SERVING: 1,
  NOT_SERVING: 2,
  SERVICE_UNKNOWN: 3
} as const;

/** Numeric serving status code for `grpc.health.v1.Health`. */
export type GrpcHealthStatusCode = (typeof GrpcHealthStatus)[keyof typeof GrpcHealthStatus];

/** Options for `createGrpcHealth()`. */
export interface GrpcHealthOptions {
  /** Initial status for the overall server entry `""` (default: `GrpcHealthStatus.SERVING`). */
  initialStatus?: GrpcHealthStatusCode;
  /** Optional initial service status map (`serviceName -> GrpcHealthStatusCode`). */
  services?: Record<string, GrpcHealthStatusCode>;
  /** Maximum number of services allowed before `List` fails with `RESOURCE_EXHAUSTED` (default: `100`). */
  maxListServices?: number;
}

/** Standard `grpc.health.v1.Health` service with runtime status controls. */
export interface GrpcHealthController extends GrpcService {
  readonly name: 'grpc.health.v1.Health';
  readonly methods: GrpcServiceDefinition;
  setStatus(service: string, status: GrpcHealthStatusCode): void;
  getStatus(service?: string): GrpcHealthStatusCode | undefined;
  clearStatus(service: string): void;
  /** Sets all services to `NOT_SERVING` and ignores `setStatus()` until `resume()`. */
  shutdown(): void;
  /** Gives all services the status back that they had before `shutdown()`. */
  resume(): void;
}

const DEFAULT_MAX_LIST_SERVICES = 100;

const HealthCheckRequest = proto.message(
  { service: proto.string(1) },
  'HealthCheckRequest'
);

const HealthCheckResponse = proto.message(
  { status: proto.enum(1, GrpcHealthStatus) },
  'HealthCheckResponse'
);

const HealthListRequest = proto.message({}, 'HealthListRequest');

const HealthListResponse = proto.message(
  {
    statuses: proto.map(1, proto.string(1), proto.nested(2, HealthCheckResponse))
  },
  'HealthListResponse'
);

function assertStatusCode(status: number): asserts status is GrpcHealthStatusCode {
  if (
    !Number.isInteger(status) ||
    status < GrpcHealthStatus.UNKNOWN ||
    status > GrpcHealthStatus.SERVICE_UNKNOWN
  ) {
    throw new RangeError(
      `[BareJS gRPC] Invalid health status ${String(status)}. Must be an integer in 0..3.`
    );
  }
}

interface Watcher {
  pending: GrpcHealthStatusCode | undefined;
  closed: boolean;
  wake: (() => void) | undefined;
}

/**
 * Creates a standard `grpc.health.v1.Health` service (`Check`, `Watch`, `List`)
 * compatible with Kubernetes, Envoy, Cloud Run, and `grpc-go/health`.
 */
export function createGrpcHealth(options: GrpcHealthOptions = {}): GrpcHealthController {
  const maxListServices = options.maxListServices ?? DEFAULT_MAX_LIST_SERVICES;
  if (!Number.isInteger(maxListServices) || maxListServices <= 0) {
    throw new RangeError(
      `[BareJS gRPC] maxListServices must be a positive integer (got ${String(maxListServices)})`
    );
  }

  const initialStatus = options.initialStatus ?? GrpcHealthStatus.SERVING;
  assertStatusCode(initialStatus);

  const statuses = new Map<string, GrpcHealthStatusCode>();
  statuses.set('', initialStatus);
  if (options.services) {
    for (const [name, status] of Object.entries(options.services)) {
      assertStatusCode(status);
      statuses.set(name, status);
    }
  }

  const watchers = new Map<string, Set<Watcher>>();
  let shuttingDown = false;
  let beforeShutdown: Map<string, GrpcHealthStatusCode> | undefined;

  const notify = (service: string, status: GrpcHealthStatusCode): void => {
    const set = watchers.get(service);
    if (!set || set.size === 0) return;
    for (const watcher of set) {
      if (watcher.closed) continue;
      watcher.pending = status;
      const wake = watcher.wake;
      if (wake) {
        watcher.wake = undefined;
        wake();
      }
    }
  };

  const setStatus = (service: string, status: GrpcHealthStatusCode): void => {
    if (typeof service !== 'string') {
      throw new TypeError('[BareJS gRPC] Health service name must be a string');
    }
    assertStatusCode(status);
    // Match grpc-go/health: ignore updates while shutting down so probes stay NOT_SERVING
    if (shuttingDown) return;
    statuses.set(service, status);
    notify(service, status);
  };

  const getStatus = (service: string = ''): GrpcHealthStatusCode | undefined => statuses.get(service);

  const clearStatus = (service: string): void => {
    if (typeof service !== 'string') {
      throw new TypeError('[BareJS gRPC] Health service name must be a string');
    }
    if (!statuses.delete(service)) return;
    notify(service, GrpcHealthStatus.SERVICE_UNKNOWN);
  };

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    beforeShutdown = new Map(statuses);
    statuses.set('', GrpcHealthStatus.NOT_SERVING);
    for (const key of statuses.keys()) {
      statuses.set(key, GrpcHealthStatus.NOT_SERVING);
      notify(key, GrpcHealthStatus.NOT_SERVING);
    }
    for (const [key, set] of watchers.entries()) {
      if (!statuses.has(key) && set.size > 0) {
        notify(key, GrpcHealthStatus.NOT_SERVING);
      }
    }
  };

  const resume = (): void => {
    if (!shuttingDown) return;
    shuttingDown = false;
    for (const [service, status] of beforeShutdown!) if (statuses.has(service)) setStatus(service, status);
    // Services that nobody has set
    for (const service of watchers.keys()) if (!statuses.has(service)) notify(service, GrpcHealthStatus.SERVICE_UNKNOWN);
    beforeShutdown = undefined;
  };

  const methods: GrpcServiceDefinition = {
    Check: {
      request: HealthCheckRequest,
      response: HealthCheckResponse,
      handler(req: { service?: string }) {
        const service = req.service ?? '';
        const status = statuses.get(service);
        if (status === undefined) {
          throw new GrpcError(GrpcStatus.NOT_FOUND, `Unknown service: ${service}`);
        }
        return { status };
      }
    },
    Watch: {
      kind: 'server-stream',
      request: HealthCheckRequest,
      response: HealthCheckResponse,
      async *handler(req: { service?: string }, ctx: GrpcContext) {
        const service = req.service ?? '';
        let lastSent = statuses.get(service) ?? GrpcHealthStatus.SERVICE_UNKNOWN;
        const watcher: Watcher = { pending: undefined, closed: false, wake: undefined };
        let set = watchers.get(service);
        if (!set) {
          set = new Set<Watcher>();
          watchers.set(service, set);
        }
        set.add(watcher);

        const onAbort = (): void => {
          watcher.closed = true;
          const wake = watcher.wake;
          if (wake) {
            watcher.wake = undefined;
            wake();
          }
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });

        try {
          // The watcher is registered by now, so a change during this reply is not lost
          yield { status: lastSent };
          while (!watcher.closed && !ctx.signal.aborted) {
            if (watcher.pending === undefined) {
              await new Promise<void>((resolve) => {
                watcher.wake = resolve;
              });
            }
            if (watcher.closed || ctx.signal.aborted) break;
            const next = watcher.pending;
            watcher.pending = undefined;
            if (next !== undefined && next !== lastSent) {
              lastSent = next;
              yield { status: next };
            }
          }
        } finally {
          watcher.closed = true;
          ctx.signal.removeEventListener('abort', onAbort);
          const current = watchers.get(service);
          if (current) {
            current.delete(watcher);
            if (current.size === 0) watchers.delete(service);
          }
        }
      }
    },
    List: {
      request: HealthListRequest,
      response: HealthListResponse,
      handler() {
        if (statuses.size > maxListServices) {
          throw new GrpcError(GrpcStatus.RESOURCE_EXHAUSTED, 'Too many services');
        }
        const record: Record<string, { status: GrpcHealthStatusCode }> = Object.create(null);
        for (const [service, status] of statuses.entries()) {
          record[service] = { status };
        }
        return { statuses: record };
      }
    }
  };

  return {
    name: 'grpc.health.v1.Health',
    methods,
    setStatus,
    getStatus,
    clearStatus,
    shutdown,
    resume
  };
}
