import type { Context, Middleware, Next } from '../core/context';
import { discardReply } from '../core/discard-reply';
import { joinPipeline } from '../core/pipeline';

/** Configuration and type contract for `TimeoutOptions`. */
export interface TimeoutOptions {
  status?: number;
  message?: string;
}

/** BareJS exported `timeout`. */
export const timeout = (ms = 10000, options: TimeoutOptions = {}): Middleware => {
  const status = options.status ?? 408;
  const message = options.message ?? 'Request Timeout';
  const delayMs = Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 2 ** 31 - 1) : 2 ** 31 - 1;

  const mw: Middleware = joinPipeline(async (ctx: Context, next: Next) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // An `idempotency()` ahead of this one must know that the handler still runs
    const late: { work?: Promise<any> } | undefined = (ctx as any)._late;
    try {
      const nextPromise = Promise.resolve(next());
      const timeoutPromise = new Promise<Response>((resolve) => {
        timer = setTimeout(() => {
          ctx._detached = true;
          // `idempotency()` stores the late reply. Otherwise nobody reads it.
          if (late) {
            late.work = nextPromise;
            nextPromise.catch(() => {});
          } else {
            nextPromise.then(discardReply, discardReply);
          }
          resolve(
            Response.json(
              { status: 'error', code: 'REQUEST_TIMEOUT', message },
              { status }
            )
          );
        }, delayMs);
      });
      return await Promise.race([nextPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  });
  (mw as any).__timeout = { ms: delayMs, status, message };
  return mw;
};
