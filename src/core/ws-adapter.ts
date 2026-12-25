import { compileSingleSchema, buildHeaderObject, coerceFields } from '../security/validators';
import { isAllowedOrigin } from './origin';
import { formParams } from '../utils/form-params';
import {
  matchWsRoute,
  attachWsPubSub,
  runWsHook,
  type WebSocketRouteHandler,
  type WsMatchResult,
  type WsUpgradeAuthorizer,
  type WsUpgradeResult
} from './ws-match';

const rejectUpgrade = (status: number, code: string, error?: any): WsUpgradeResult => ({
  ok: false,
  response: Response.json({ status: 'error', code, error }, { status })
});

/** Checks the `Origin` header, then the `query`/`headers` schemas, of a matched upgrade request. */
export function authorizeWsUpgrade(
  matched: WsMatchResult,
  req: Request,
  gate?: () => Promise<WsUpgradeResult>
): WsUpgradeResult | Promise<WsUpgradeResult> {
  const { handler, params } = matched;
  if (!isAllowedOrigin(req, handler.allowedOrigins)) {
    return rejectUpgrade(403, 'WS_ORIGIN_FORBIDDEN', 'Origin is not allowed. Add it to `allowedOrigins`.');
  }
  const validate = (extra?: any): WsUpgradeResult | Promise<WsUpgradeResult> => {
    const base = { ...handler, ...(params ? { params } : {}), ...extra };
    if (!handler.__validateUpgrade) return { ok: true, data: base };
    const finish = (r: any): WsUpgradeResult =>
      r?.ok
        ? {
            ok: true,
            data: {
              ...base,
              ...(r.query !== undefined ? { query: r.query } : {}),
              ...(r.headers !== undefined ? { headers: r.headers } : {})
            }
          }
        : rejectUpgrade(400, r?.code || 'WS_UPGRADE_INVALID', r?.error);
    const out: any = handler.__validateUpgrade(req.url, req.headers as any);
    return out && typeof out.then === 'function' ? (out as Promise<any>).then(finish) : finish(out);
  };
  return gate ? gate().then((r) => (r.ok ? validate(r.data) : r)) : validate();
}

/**
 * Wraps a WebSocketRouteHandler with pre-compiled fail-closed body/query/headers validation.
 * Returns the original handler untouched when no schemas are declared (zero overhead).
 */
export function wrapWsHandlerWithValidation(handler: WebSocketRouteHandler): WebSocketRouteHandler {
  const hasBody = Boolean(handler.body);
  const hasQuery = Boolean(handler.query);
  const hasHeaders = Boolean(handler.headers);

  if (!hasBody && !hasQuery && !hasHeaders) {
    return handler;
  }

  const bodyCheck = hasBody ? compileSingleSchema(handler.body) : null;
  const queryCheck = hasQuery ? compileSingleSchema(handler.query) : null;
  const headersCheck = hasHeaders ? compileSingleSchema(handler.headers) : null;

  const wrapped: WebSocketRouteHandler = {
    ...(handler as any),
    message: bodyCheck && handler.message
      ? (ws: any, raw: any) => {
          const reportErr = (code: string, error: any) => {
            if (handler.onValidationError) {
              handler.onValidationError(ws, { code, error, raw });
            } else {
              try {
                ws.send?.(JSON.stringify({ status: 'error', code, error }));
              } catch {}
            }
          };

          const safeReviver = (k: string, v: any) =>
            k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v;

          let parsed: any = raw;
          if (typeof raw === 'string') {
            try {
              parsed = JSON.parse(raw, safeReviver);
            } catch {
              reportErr('WS_INVALID_JSON', 'Malformed JSON message');
              return;
            }
          } else if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
            try {
              parsed = JSON.parse(new TextDecoder().decode(raw), safeReviver);
            } catch {
              reportErr('WS_INVALID_JSON', 'Malformed JSON message');
              return;
            }
          }

          let res: any;
          try {
            res = bodyCheck(parsed);
          } catch (e: any) {
            reportErr('WS_VALIDATION_FAILED', e?.message || 'Validation failed');
            return;
          }

          if (res && typeof res.then === 'function') {
            return (res as Promise<{ ok: boolean; data?: any; error?: any }>).then(
              (resolved) => {
                if (!resolved || !resolved.ok) {
                  reportErr('WS_VALIDATION_FAILED', resolved?.error ?? 'Validation failed');
                  return;
                }
                return handler.message!(ws, resolved.data);
              },
              (err) => {
                reportErr('WS_VALIDATION_FAILED', err?.message || 'Validation failed');
              }
            );
          }

          if (!res || !res.ok) {
            reportErr('WS_VALIDATION_FAILED', res?.error ?? 'Validation failed');
            return;
          }
          return handler.message!(ws, res.data);
        }
      : (handler.message as any)
  };

  if (queryCheck || headersCheck) {
    wrapped.__validateUpgrade = (urlOrReq: string | Request, rawHeaders?: Record<string, string> | Headers) => {
      const urlStr = typeof urlOrReq === 'string' ? urlOrReq : urlOrReq.url;
      const runHeaders = (validQuery?: any): any => {
        if (!headersCheck) return { ok: true, query: validQuery };
        const src = rawHeaders ?? (typeof urlOrReq !== 'string' ? urlOrReq.headers : undefined);
        const hdrObj = buildHeaderObject(src, handler.headers);
        try {
          const hr: any = headersCheck(hdrObj);
          if (hr && typeof hr.then === 'function') {
            return (hr as Promise<any>).then(
              (r) => (r?.ok ? { ok: true, query: validQuery, headers: r.data } : { ok: false, code: 'WS_HEADERS_INVALID', error: r?.error }),
              (e) => ({ ok: false, code: 'WS_HEADERS_INVALID', error: e?.message || 'Validation failed' })
            );
          }
          return hr?.ok ? { ok: true, query: validQuery, headers: hr.data } : { ok: false, code: 'WS_HEADERS_INVALID', error: hr?.error };
        } catch (e: any) {
          return { ok: false, code: 'WS_HEADERS_INVALID', error: e?.message || 'Validation failed' };
        }
      };

      if (queryCheck) {
        const hashIdx = urlStr.indexOf('#');
        const cleanUrl = hashIdx === -1 ? urlStr : urlStr.slice(0, hashIdx);
        const qIdx = cleanUrl.indexOf('?');
        const qObj: Record<string, string> = {};
        if (qIdx !== -1) {
          const sp = formParams(cleanUrl.slice(qIdx + 1));
          sp.forEach((v, k) => {
            if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') qObj[k] = v;
          });
        }
        try {
          const qr: any = queryCheck(coerceFields(qObj, handler.query));
          if (qr && typeof qr.then === 'function') {
            return (qr as Promise<any>).then(
              (r) => (r?.ok ? runHeaders(r.data) : { ok: false, code: 'WS_QUERY_INVALID', error: r?.error }),
              (e) => ({ ok: false, code: 'WS_QUERY_INVALID', error: e?.message || 'Validation failed' })
            );
          }
          if (!qr?.ok) return { ok: false, code: 'WS_QUERY_INVALID', error: qr?.error };
          return runHeaders(qr.data);
        } catch (e: any) {
          return { ok: false, code: 'WS_QUERY_INVALID', error: e?.message || 'Validation failed' };
        }
      }
      return runHeaders();
    };
  }

  return wrapped;
}

/**
 * Wraps a compiled fetch handler with Deno's `Deno.upgradeWebSocket` + pub/sub support.
 */
export function wrapDenoWsFetch(
  wsRoutes: Map<string, WebSocketRouteHandler>,
  denoUpgrade: (req: Request) => { socket: WebSocket; response: Response },
  compiledFetch: (req: Request, peerIp?: any) => any,
  authorize: WsUpgradeAuthorizer = (matched, req) => authorizeWsUpgrade(matched, req)
): (req: Request, peerIp?: any) => any {
  const denoWsTopics = new Map<string, Set<any>>();
  return (req: Request, peerIp?: any) => {
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const matched = matchWsRoute(wsRoutes, req.url);
      if (matched) {
        const completeDenoUpgrade = (result: WsUpgradeResult) => {
          if (!result.ok) return result.response;
          const { socket, response } = denoUpgrade(req);
          (socket as any).data = result.data;
          const cleanupTopics = attachWsPubSub(denoWsTopics, socket);
          if (matched.handler.open) socket.onopen = () => runWsHook(socket, matched.handler.open);
          if (matched.handler.message) {
            socket.onmessage = (ev: MessageEvent) => {
              if (socket.readyState > 1) return;
              const payload = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : ev.data;
              runWsHook(socket, matched.handler.message, payload);
            };
          }
          socket.onclose = (ev: CloseEvent) => {
            cleanupTopics();
            runWsHook(socket, matched.handler.close, ev.code, ev.reason);
          };
          return response;
        };
        const result = authorize(matched, req, peerIp);
        return result instanceof Promise ? result.then(completeDenoUpgrade) : completeDenoUpgrade(result);
      }
    }
    return compiledFetch(req, peerIp);
  };
}
