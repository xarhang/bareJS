import { encodeText } from './encode';
import type { WsRelay } from './ws-relay';

/** Configuration and type contract for `WebSocketRouteHandler`. */
export interface WebSocketRouteHandler<Body = string | Buffer, Query = any, Headers = any, Res = any> {
  /** Optional schema (Standard Schema v1 / TypeBox / Zod / Native) for incoming JSON messages */
  body?: any;
  /** Optional schema for WebSocket upgrade query parameters */
  query?: any;
  /** Optional schema for WebSocket upgrade request headers */
  headers?: any;
  /** Optional schema describing outgoing server messages (for typed bareTreaty/bareClient) */
  response?: any;
  /**
   * Extra browser origins allowed to connect, e.g. `['https://app.example.com']` (`'*'` allows any).
   * Same-host origins and clients that send no `Origin` header are always allowed.
   */
  allowedOrigins?: string[];
  /** Optional error callback when an incoming WS message fails `body` validation */
  onValidationError?: (ws: any, error: { code: string; error: any; raw: any }) => void;
  open?: (ws: any) => void;
  message?: (ws: any, message: Body) => void | Promise<void>;
  close?: (ws: any, code: number, reason: string) => void;
  drain?: (ws: any) => void;
  /** @internal Middleware registered before this route; it runs on the upgrade request. */
  __middleware?: any[];
  /** @internal Pre-compiled fail-closed upgrade validator (only present when query/headers schema is set) */
  __validateUpgrade?: (urlOrReq: string | Request, headers?: Record<string, string> | Headers) =>
    | { ok: true; query?: Query; headers?: Headers }
    | { ok: false; code: string; error: any }
    | Promise<{ ok: true; query?: Query; headers?: Headers } | { ok: false; code: string; error: any }>;
}

/** Outcome of the checks that run before a WebSocket upgrade. */
export type WsUpgradeResult = { ok: true; data: any } | { ok: false; response: Response };

/** Decides whether a matched upgrade request may open a WebSocket, and builds its `ws.data`. */
export type WsUpgradeAuthorizer = (
  matched: WsMatchResult,
  req: Request,
  peerIp?: any
) => WsUpgradeResult | Promise<WsUpgradeResult>;

/** Configuration and type contract for `WsMatchResult`. */
export interface WsMatchResult {
  handler: WebSocketRouteHandler;
  params?: Record<string, string>;
}

const WS_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const safeDecodeWs = (s: string): string => {
  if (s.indexOf('%') === -1) return s;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * The fixed part of a route as a url has it: `/ລາວ` arrives percent-encoded. Other spellings, such as `/%61dmin` for
 * `/admin`, are another path, as for HTTP routes. Middleware that looks for `/admin` in the url would not see it.
 */
const isSentAs = (part: string, sent: string): boolean =>
  part === sent || (/[^\x21-\x7e]|["<>`{}^]/.test(part) && part.replace(/[^\x21-\x7e]+|["<>`{}^]/g, (text) => encodeText(text)) === sent);

const paramSegments = new Map<string, { name: string; regex?: RegExp }>();
/** The name and the pattern of `:id` or `:id{[0-9]+}`, as the routes of HTTP read them. Throws when the pattern is wrong. */
export const readParamSegment = (part: string): { name: string; regex?: RegExp } => {
  let known = paramSegments.get(part);
  if (!known) {
    const brace = part.indexOf('{');
    known = brace !== -1 && part.endsWith('}')
      ? { name: part.slice(1, brace), regex: new RegExp(`^(?:${part.slice(brace + 1, -1)})$`) }
      : { name: part.slice(1) };
    paramSegments.set(part, known);
  }
  return known;
};

/** A segment that a url parser takes out: `.` or `..`, also as `%2e`. */
const DOT_SEGMENT_RE = /\/(?:\.|%2e){1,2}(?:\/|$)/i;

/**
 * Matches a request URL (or path) against registered WebSocket route patterns
 * supporting exact paths, `:param` and `:param{regex}` segments, and `*` catch-all wildcards.
 */
export function matchWsRoute(
  wsRoutes: Map<string, WebSocketRouteHandler>,
  urlOrPath: string
): WsMatchResult | undefined {
  const hashIdx = urlOrPath.indexOf('#');
  const withoutHash = hashIdx === -1 ? urlOrPath : urlOrPath.slice(0, hashIdx);
  let path = withoutHash;
  const schemeIdx = withoutHash.indexOf('://');
  if (schemeIdx > 0 && /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(withoutHash.slice(0, schemeIdx))) {
    const afterScheme = schemeIdx + 3;
    const s = withoutHash.indexOf('/', afterScheme);
    const q = withoutHash.indexOf('?', afterScheme);
    if (s === -1 || (q !== -1 && q < s)) {
      path = '/';
    } else {
      path = q === -1 ? withoutHash.slice(s) : withoutHash.slice(s, q);
    }
  } else {
    const q = withoutHash.indexOf('?');
    if (q !== -1) path = withoutHash.slice(0, q);
  }
  // Node.js and uWebSockets.js give the path as it was sent. Middleware sees the one of the url, so the route must too.
  if (path.includes('\\') || DOT_SEGMENT_RE.test(path)) {
    try {
      path = new URL(`http://a${path}`).pathname;
    } catch {
      return undefined;
    }
  }
  const collapsed = path.replace(/\/+/g, '/');
  const normalized = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;

  const isLiteralPath = (p: string) => p.indexOf(':') === -1 && p.indexOf('*') === -1;
  const exact = isLiteralPath(normalized) ? wsRoutes.get(normalized) : undefined;
  if (exact) return { handler: exact };
  if (normalized.includes('%')) {
    for (const [pattern, handler] of wsRoutes) if (isLiteralPath(pattern) && isSentAs(pattern, normalized)) return { handler };
  }

  const reqParts = normalized.split('/').filter(Boolean);
  for (const [pattern, h] of wsRoutes) {
    if (!pattern.includes(':') && !pattern.includes('*')) continue;
    const patParts = pattern.split('/').filter(Boolean);
    const matched: Record<string, string> = Object.create(null);
    let ok = true;
    for (let i = 0; i < patParts.length; i++) {
      const pp = patParts[i]!;
      if (pp === '*') {
        matched['*'] = reqParts.slice(i).map(safeDecodeWs).join('/');
        break;
      }
      if (i >= reqParts.length) { ok = false; break; }
      if (pp.startsWith(':')) {
        const { name, regex } = readParamSegment(pp);
        const value = safeDecodeWs(reqParts[i]!);
        if (regex && !regex.test(value)) { ok = false; break; }
        if (!WS_FORBIDDEN_KEYS.has(name)) matched[name] = value;
      } else if (!isSentAs(pp, reqParts[i]!)) {
        ok = false; break;
      }
    }
    if (ok && (patParts.includes('*') || patParts.length === reqParts.length)) {
      return { handler: h, params: matched };
    }
  }
  return undefined;
}

const failWsHook = (ws: any, err: unknown): void => {
  console.error('[BareJS] WebSocket handler error:', err);
  try { ws.close(1011, 'Internal error'); } catch {}
};

/**
 * Runs a WebSocket route callback. An error, thrown or async, closes that socket with `1011`
 * instead of reaching the runtime as an uncaught error, which stops the whole process.
 */
export function runWsHook(ws: any, hook: ((...args: any[]) => any) | undefined, ...args: any[]): void {
  if (!hook) return;
  try {
    const out = hook.call(ws.data, ws, ...args);
    if (out && typeof out.then === 'function') out.then(undefined, (err: unknown) => failWsHook(ws, err));
  } catch (err) {
    failWsHook(ws, err);
  }
}

/** Sends to every subscriber of `topic` but `sender`. Returns how many got it. */
export const sendToTopic = (topics: Map<string, Set<any>>, topic: string, msg: any, sender?: any): number => {
  const set = topics.get(topic);
  if (!set) return 0;
  let count = 0;
  for (const peer of set) {
    if (peer === sender) continue;
    try {
      if (peer.send(msg) !== 0) count++;
    } catch {}
  }
  return count;
};

/**
 * Attaches Bun-compatible `subscribe(topic)`, `unsubscribe(topic)`, and `publish(topic, msg)`
 * pub/sub methods to a WebSocket wrapper (Node.js native/ws, Deno, and in-memory `bareTreaty`).
 * `relay` passes published messages on to the other workers of a cluster.
 * Returns a cleanup callback that removes the socket from all subscribed topics on close.
 */
export function attachWsPubSub(
  topics: Map<string, Set<any>>,
  ws: any,
  relay?: WsRelay
): () => void {
  const joined = new Set<string>();
  let closed = false;
  ws.subscribe = (topic: string) => {
    if (closed) return;
    let set = topics.get(topic);
    if (!set) {
      set = new Set();
      topics.set(topic, set);
    }
    set.add(ws);
    joined.add(topic);
  };
  ws.unsubscribe = (topic: string) => {
    const set = topics.get(topic);
    if (set) {
      set.delete(ws);
      if (set.size === 0) topics.delete(topic);
    }
    joined.delete(topic);
  };
  ws.publish = (topic: string, msg: any) => {
    const count = sendToTopic(topics, topic, msg, ws);
    relay?.(topic, msg);
    return count;
  };
  return () => {
    closed = true;
    for (const topic of joined) {
      const set = topics.get(topic);
      if (set) {
        set.delete(ws);
        if (set.size === 0) topics.delete(topic);
      }
    }
    joined.clear();
  };
}
