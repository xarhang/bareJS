import type { ServeTlsOptions } from '../runtime/types';

/** Configuration and type contract for `ClusterListenOptions`. */
export interface ClusterListenOptions {
  maxRequestBodySize?: number;
  trustProxy?: boolean | string[];
  engine?: 'auto' | 'http' | 'uws';
  tls?: ServeTlsOptions;
  /** Graceful drain timeout in ms before force-killing worker processes (default: `5000`). */
  drainTimeoutMs?: number;
}

/** Configuration and type contract for `ClusterAppLike`. */
export interface ClusterAppLike {
  listen(
    port?: number,
    hostname?: string,
    reusePort?: boolean,
    options?: ClusterListenOptions
  ): any;
  stop(closeActiveConnections?: boolean): Promise<void>;
}

/**
 * Multi-core cluster launcher for Bun (`reusePort`) and Node.js (`node:cluster`).
 * Sends `DRAIN_REQUEST` IPC to worker processes before force-killing after `drainTimeoutMs`.
 */
export async function startCluster(
  app: ClusterAppLike,
  runtimeName: string,
  port?: number,
  workers?: number,
  hostname: string = '0.0.0.0',
  options: ClusterListenOptions = {}
): Promise<{ stop: () => Promise<void> | void; workers: number }> {
  const os = await import('node:os');
  const count = Math.max(
    1,
    workers ?? (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length)
  );
  const drainTimeoutMs = Math.max(100, options.drainTimeoutMs ?? 5000);

  if (runtimeName === 'bun') {
    const bunGlobal = (globalThis as any).Bun;
    if (process.env.BARE_CLUSTER_WORKER === '1' || count === 1) {
      app.listen(port, hostname, true, options);
      return { stop: () => app.stop(false), workers: 1 };
    }
    const children: any[] = [];
    for (let i = 1; i < count; i++) {
      children.push(
        bunGlobal.spawn([process.execPath, ...process.argv.slice(1)], {
          env: { ...process.env, BARE_CLUSTER_WORKER: '1' },
          stdout: 'inherit',
          stderr: 'inherit'
        })
      );
    }
    app.listen(port, hostname, true, options);
    return {
      workers: count,
      stop: async () => {
        for (const c of children) {
          try { c.kill('SIGTERM'); } catch {}
        }
        await Promise.all([
          app.stop(false),
          Promise.race([
            Promise.all(children.map((c) => c.exited?.catch?.(() => {}) ?? Promise.resolve())),
            new Promise<void>((resolve) => {
              const t = setTimeout(() => {
                for (const c of children) {
                  try { c.kill('SIGKILL'); } catch {}
                }
                resolve();
              }, drainTimeoutMs);
              if (typeof (t as any).unref === 'function') (t as any).unref();
            })
          ])
        ]);
      }
    };
  }

  const clusterMod: any = await import('node:cluster');
  const cluster = clusterMod.default ?? clusterMod;
  if (cluster.isPrimary && count > 1) {
    const spawned: any[] = [];
    for (let i = 0; i < count; i++) {
      spawned.push(cluster.fork());
    }
    return {
      workers: count,
      stop: async () => {
        const waitExits = spawned.map(
          (w) =>
            new Promise<void>((resolve) => {
              if (w.isDead?.()) return resolve();
              w.once('exit', () => resolve());
              try {
                if (typeof w.send === 'function' && w.isConnected?.()) {
                  w.send({ type: 'DRAIN_REQUEST' });
                } else {
                  w.kill('SIGTERM');
                }
              } catch {
                try { w.kill('SIGTERM'); } catch {}
              }
            })
        );
        await Promise.race([
          Promise.all(waitExits),
          new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              for (const w of spawned) {
                try { if (!w.isDead?.()) w.kill('SIGKILL'); } catch {}
              }
              resolve();
            }, drainTimeoutMs);
            if (typeof (t as any).unref === 'function') (t as any).unref();
          })
        ]);
      }
    };
  }

  app.listen(port, hostname, true, options);
  return { stop: () => app.stop(false), workers: count };
}
