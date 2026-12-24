import type { RuntimeDriver, RuntimeFileHandle, RuntimePasswordConfig, ServeOptions, ServerHandle } from './types';
import { TRUSTED_FRAMING } from '../core/context';
import { authorizeWsUpgrade } from '../core/ws-adapter';
import { matchWsRoute, type WebSocketRouteHandler, type WsUpgradeResult } from '../core/ws-match';

const _zstd = typeof (globalThis as any).Bun?.zstdCompressSync === 'function'
  ? (data: Uint8Array): Uint8Array => (globalThis as any).Bun.zstdCompressSync(data)
  : undefined;

/** BareJS exported `bunDriver`. */
export const bunDriver: RuntimeDriver = {
  name: 'bun',

  serve(opts: ServeOptions): ServerHandle {
    const wsCfg = opts.ws;
    const routes = opts.routes;
    const toBunPem = (v?: string | Uint8Array) =>
      typeof v === 'string' && !v.includes('-----BEGIN') ? Bun.file(v) : v;
    const tls = opts.tls
      ? {
          key: toBunPem(opts.tls.keyFileName ?? opts.tls.key),
          cert: toBunPem(opts.tls.certFileName ?? opts.tls.cert),
          ...(opts.tls.passphrase ? { passphrase: opts.tls.passphrase } : {}),
          ...(opts.tls.ca ? { ca: toBunPem(opts.tls.ca) } : {})
        }
      : undefined;
    let server: any;
    try {
      server = wsCfg
        ? Bun.serve<WebSocketRouteHandler>({
            port: opts.port,
            hostname: opts.hostname,
            reusePort: opts.reusePort,
            maxRequestBodySize: opts.maxRequestBodySize,
            ...(opts.idleTimeout !== undefined ? { idleTimeout: opts.idleTimeout } : {}),
            ...(opts.http2 !== undefined ? { http2: opts.http2 } : {}),
            ...(opts.http3 !== undefined ? { http3: opts.http3 } : {}),
            ...(routes ? { routes } : {}),
            ...(tls ? { tls } : {}),
            fetch(req: Request, srv: any) {
              if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
                const matched = matchWsRoute(wsCfg.routes, req.url);
                if (matched) {
                  const finish = (result: WsUpgradeResult): any => {
                    if (!result.ok) return result.response;
                    return srv.upgrade(req, { data: result.data }) ? undefined : new Response('Upgrade failed', { status: 400 });
                  };
                  const result = wsCfg.authorize ? wsCfg.authorize(matched, req, srv) : authorizeWsUpgrade(matched, req);
                  return result instanceof Promise ? result.then(finish) : finish(result);
                }
              }
              (req as any)[TRUSTED_FRAMING] = true;
              return opts.fetch(req, srv);
            },
            websocket: wsCfg.adapter
          } as any)
        : Bun.serve({
            port: opts.port,
            hostname: opts.hostname,
            reusePort: opts.reusePort,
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
          } as any);
    } catch (err: any) {
      if (err?.code === 'EADDRINUSE' || /in use/i.test(err?.message || '')) {
        throw new Error(`[BareJS] Port ${opts.port} is already in use on ${opts.hostname}. Choose a different port or stop the existing process.`);
      }
      throw err;
    }

    return {
      stop(closeActiveConnections = false) {
        if (closeActiveConnections) {
          server.stop(true);
          return;
        }
        const p = server.stop(false);
        if (!p || typeof (p as any).then !== 'function') return;
        return new Promise<void>((resolve) => {
          const t = setTimeout(() => resolve(), 5000);
          if (typeof (t as any).unref === 'function') (t as any).unref();
          Promise.resolve(p).then(
            () => { clearTimeout(t); resolve(); },
            () => { clearTimeout(t); resolve(); }
          );
        });
      },
      port: server.port ?? opts.port,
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
