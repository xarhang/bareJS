/** The request for code that only reads its url, method and headers. On `node:http` this does not make the real one. */
export const requestOf = (ctx: { req: Request }): Request => (ctx as { _src?: Request })._src ?? ctx.req;

/** Set on the `GET` request that stands in for a `HEAD` request. */
const FOR_HEAD = Symbol.for('barejs.head');

/** True when nobody will read the body of the reply, so a stream does not have to start its source. */
export const isHeadRequest = (req: Request | undefined): boolean => req?.method === 'HEAD' || (req as any)?.[FOR_HEAD] === true;

/**
 * Gives a `HEAD` request a signal that also fires when `end()` is called. The handler may have started a stream that
 * nobody will read, and a source often watches only this signal. `get` makes the request look like a `GET`.
 */
export const openHeadRequest = (req: Request, get: boolean): { req: Request; end: () => void } => {
  const reply = new AbortController();
  const client: AbortSignal | undefined = req.signal;
  const onGone = () => reply.abort();
  if (client?.aborted) onGone();
  else client?.addEventListener('abort', onGone, { once: true });
  const original = req;
  if (get) {
    req = new Request(req.url, { method: 'GET', headers: req.headers, signal: reply.signal });
    (req as any)[FOR_HEAD] = true;
  } else {
    Object.defineProperty(req, 'signal', { value: reply.signal, configurable: true });
  }
  return {
    req,
    end() {
      client?.removeEventListener('abort', onGone);
      reply.abort();
      // An app can send the same request object again
      if (!get) delete (original as any).signal;
    }
  };
};
