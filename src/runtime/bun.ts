import type { RuntimeDriver, RuntimeFileHandle, RuntimePasswordConfig, ServeOptions, ServerHandle } from './types';
import { TRUSTED_FRAMING } from '../core/context';
import { authorizeWsUpgrade } from '../core/ws-adapter';
import { createWsRelay, type WsRelay } from '../core/ws-relay';
import { matchWsRoute, type WebSocketRouteHandler, type WsUpgradeResult } from '../core/ws-match';

const _zstd = typeof (globalThis as any).Bun?.zstdCompressSync === 'function'
  ? (data: Uint8Array): Uint8Array => (globalThis as any).Bun.zstdCompressSync(data)
  : undefined;

/** Makes the publish methods of a socket or a server also reach the other workers of a cluster. */
const relayPublish = (target: any, relay: WsRelay): void => {
  for (const [method, isBinary] of [['publish', undefined], ['publishText', false], ['publishBinary', true]] as const) {
    const publish = target[method];
    if (typeof publish !== 'function') continue;
    target[method] = (topic: string, data: any, compress?: boolean) => {
      const sent = publish.call(target, topic, data, compress);
      relay(topic, data, isBinary);
      return sent;
    };
  }
};

let warnedAbout: string | undefined;

const OLDEST_BUN = [1, 4, 4] as const;

/**
 * Warns once about a Bun before 1.4.4. Its HTTP server has problems that BareJS cannot repair. Before 1.4, some versions
 * accept two different `Content-Length` headers (a proxy that takes the other one lets a second request through) and
 * a body in tiny chunks takes seconds of CPU time. Before 1.4.4, `tls.ca` refuses every client without a certificate.
 */
export const warnAboutOldBun = (version: string | undefined): void => {
  if (!version || version === warnedAbout) return;
  const parts = version.split('-')[0]!.split('.').map(Number);
  const at = OLDEST_BUN.findIndex((oldest, i) => parts[i] !== oldest);
  if (at === -1 || !(parts[at]! < OLDEST_BUN[at]!)) return;
  warnedAbout = version;
  console.warn(`[BareJS] The HTTP server of Bun ${version} has known problems, some of them security problems. Install Bun ${OLDEST_BUN.join('.')} or later (\`bun upgrade\`).`);
};

/** BareJS exported `bunDriver`. */
export const bunDriver: RuntimeDriver = {
  name: 'bun',

  serve(opts: ServeOptions): ServerHandle {
    const wsCfg = opts.ws;
    const routes = opts.routes;
    const toBunPem = (v?: string | Uint8Array) =>
      typeof v === 'string' && !v.includes('-----BEGIN') ? Bun.file(v) : v;
    if (opts.tls && !(opts.tls.keyFileName ?? opts.tls.key)) {
      throw new TypeError('[BareJS] `tls` needs `key` and `cert`. Without them the server would answer in plain HTTP.');
    }
    const tls = opts.tls
      ? {
          key: toBunPem(opts.tls.keyFileName ?? opts.tls.key),
          cert: toBunPem(opts.tls.certFileName ?? opts.tls.cert),
          ...(opts.tls.passphrase ? { passphrase: opts.tls.passphrase } : {}),
          ...(opts.tls.ca ? { ca: toBunPem(opts.tls.ca) } : {})
        }
      : undefined;
    let server: any;
    let nativeRoutes = Boolean(routes);
    let relay: WsRelay | undefined;
    let stopping = false;
    const openSockets = new Set<any>();
    const closeSocket = (ws: any) => ws.close(1001, 'Server is shutting down');
    const adapter = wsCfg?.adapter;
    /** The clients of WebSockets, when the server only sees the address of what is in front of it. */
    const clientIps = new WeakMap<object, string | undefined>();
    const address = opts.sharesPort
      ? { port: 0, hostname: '127.0.0.1' }
      : { port: opts.port, hostname: opts.hostname, reusePort: opts.reusePort };
    const cfg: any = wsCfg
        ? {
            ...address,
            maxRequestBodySize: opts.maxRequestBodySize,
            ...(opts.idleTimeout !== undefined ? { idleTimeout: opts.idleTimeout } : {}),
            ...(opts.http2 !== undefined ? { http2: opts.http2 } : {}),
            ...(opts.http3 !== undefined ? { http3: opts.http3 } : {}),
            ...(routes ? { routes } : {}),
            ...(tls ? { tls } : {}),
            fetch(req: Request, srv: any) {
              if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
                if (req.url.charCodeAt(0) === 47) return new Response('Bad Request', { status: 400 });
                const matched = matchWsRoute(wsCfg.routes, req.url);
                if (matched) {
                  const finish = (result: WsUpgradeResult): any => {
                    if (!result.ok) return result.response;
                    if (opts.sharesPort) clientIps.set(result.data!, srv.requestIP(req)?.address);
                    return srv.upgrade(req, { data: result.data }) ? undefined : new Response('Upgrade failed', { status: 400 });
                  };
                  const result = wsCfg.authorize ? wsCfg.authorize(matched, req, srv) : authorizeWsUpgrade(matched, req);
                  return result instanceof Promise ? result.then(finish) : finish(result);
                }
              }
              (req as any)[TRUSTED_FRAMING] = true;
              return opts.fetch(req, srv);
            },
            websocket: {
              ...adapter,
              ...(opts.wsMaxPayloadLength != null ? { maxPayloadLength: Math.max(1, Number(opts.wsMaxPayloadLength)) } : {}),
              open(ws: any) {
                // The upgrade was still being checked when stop() was called
                if (stopping) return closeSocket(ws);
                if (opts.sharesPort) Object.defineProperty(ws, 'remoteAddress', { value: clientIps.get(ws.data), configurable: true });
                openSockets.add(ws);
                if (relay) relayPublish(ws, relay);
                adapter!.open(ws);
              },
              close(ws: any, code: any, reason: any) {
                if (openSockets.delete(ws)) adapter!.close(ws, code, reason);
              }
            }
          }
        : {
            ...address,
            maxRequestBodySize: opts.maxRequestBodySize,
            ...(opts.idleTimeout !== undefined ? { idleTimeout: opts.idleTimeout } : {}),
            ...(opts.http2 !== undefined ? { http2: opts.http2 } : {}),
            ...(opts.http3 !== undefined ? { http3: opts.http3 } : {}),
            ...(routes ? { routes } : {}),
            ...(tls ? { tls } : {}),
            fetch(req: Request, srv: any) {
              (req as any)[TRUSTED_FRAMING] = true;
              return opts.fetch(req, srv);
            }
          };
    warnAboutOldBun(Bun.version);
    try {
      server = Bun.serve<WebSocketRouteHandler>(cfg);
    } catch (err: any) {
      if (err?.code === 'EADDRINUSE' || /in use/i.test(err?.message || '')) {
        throw new Error(`[BareJS] Port ${opts.port} is already in use on ${opts.hostname}. Choose a different port or stop the existing process.`);
      }
      throw err;
    }

    if (wsCfg) {
      const publish = server.publish;
      relay = createWsRelay(opts, (topic, data) => { publish.call(server, topic, data); });
      if (relay) relayPublish(server, relay);
    }

    return {
      dropRoutes() {
        if (!nativeRoutes) return;
        nativeRoutes = false;
        server.reload({ ...cfg, routes: {} });
      },
      stop(closeActiveConnections = false) {
        stopping = true;
        if (closeActiveConnections) {
          server.stop(true);
          return;
        }
        for (const ws of openSockets) closeSocket(ws);
        const p = server.stop(false);
        if (!p || typeof (p as any).then !== 'function') return;
        return new Promise<void>((resolve) => {
          const t = setTimeout(() => {
            for (const ws of openSockets) ws.terminate();
            resolve();
          }, 5000);
          if (typeof (t as any).unref === 'function') (t as any).unref();
          Promise.resolve(p).then(
            () => { clearTimeout(t); resolve(); },
            () => { clearTimeout(t); resolve(); }
          );
        });
      },
      get port() {
        return server.port ?? opts.port;
      },
      raw: server
    };
  },

  gzip(data: Uint8Array, level: number): Uint8Array {
    return Bun.gzipSync(data as any, { level: level as any });
  },

  zstd: _zstd,

  openFile(path: string): RuntimeFileHandle {
    const file = Bun.file(path);
    return {
      get type() {
        return file.type;
      },
      full() {
        return file;
      },
      slice(start: number, endExclusive: number) {
        return file.slice(start, endExclusive);
      }
    };
  },

  password: {
    hash(data: string, cfg: RuntimePasswordConfig): Promise<string> {
      if (cfg.algorithm === 'bcrypt') {
        const cost = Math.max(4, Math.min(31, cfg.timeCost));
        return Bun.password.hash(data, { algorithm: 'bcrypt', cost });
      }
      return Bun.password.hash(data, cfg);
    },
    async verify(data: string, hash: string): Promise<boolean> {
      if (!hash || typeof hash !== 'string') return false;
      try {
        return await Bun.password.verify(data, hash);
      } catch {
        return false;
      }
    }
  }
};
