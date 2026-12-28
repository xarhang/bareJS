/** The handler of `app.rpc()`, for `BareJS` and `BareEdge`. */
import { checkLimits } from './check-limit';
import { isDevEnv } from './env';
import { isRpcId } from './safe-json';

/** Options of `app.rpc()`. */
export interface JsonRpcOptions {
  /** Most calls that one request can hold (default: 100). */
  maxBatchSize?: number;
}

/** `readBody` gives `null` for a body that is malformed or not sent as JSON, because JSON-RPC has a reply of its own for it. */
export const jsonRpcHandler = (
  procedures: Record<string, (params: any, ctx: any) => any>,
  options: JsonRpcOptions,
  readBody: (ctx: any) => any
): ((ctx: any) => Promise<any>) => {
  const maxBatchSize = options.maxBatchSize ?? 100;
  checkLimits('rpc()', { maxBatchSize });

  const execCall = async (reqObj: any, ctx: any) => {
    const id = reqObj?.id;
    if (!reqObj || reqObj.jsonrpc !== '2.0' || typeof reqObj.method !== 'string' || !isRpcId(id)) {
      return { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: isRpcId(id) ? id ?? null : null };
    }
    // A call without an id is a notification: it is never answered, not even when it fails
    const notification = id === undefined;
    const fn = Object.hasOwn(procedures, reqObj.method) ? procedures[reqObj.method] : undefined;
    if (!fn) {
      return notification ? null : { jsonrpc: '2.0', error: { code: -32601, message: 'Method not found' }, id };
    }
    try {
      const result = await fn(reqObj.params, ctx);
      if (notification) return null;
      // A reply needs `result`, and JSON leaves `undefined` out
      return { jsonrpc: '2.0', result: result === undefined ? null : result, id };
    } catch (err: any) {
      if (notification) return null;
      const msg = isDevEnv() || err?.expose || (err?.status >= 400 && err?.status < 500)
        ? (err?.message || 'Internal error')
        : 'Internal error';
      return { jsonrpc: '2.0', error: { code: -32603, message: msg }, id };
    }
  };

  return async (ctx) => {
    const payload = await readBody(ctx);
    if (!payload) {
      return ctx.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }
    if (Array.isArray(payload)) {
      if (payload.length === 0 || payload.length > maxBatchSize) {
        return ctx.status(400).json({ jsonrpc: '2.0', error: { code: -32600, message: 'Invalid Request' }, id: null });
      }
      const results = (await Promise.all(payload.map((item) => execCall(item, ctx)))).filter(Boolean);
      return results.length > 0 ? results : new Response(null, { status: 204 });
    }
    const res = await execCall(payload, ctx);
    return res === null ? new Response(null, { status: 204 }) : res;
  };
};
