/**
 * WebSocket Client Implementations (in-memory BareJS app testing + standard network WebSocket).
 */
import { parseSafeJson } from '../core/safe-json';
import { matchWsRoute, attachWsPubSub } from '../core/ws-match';
import type { BareWsClient } from './types';

const parseWsPayload = (raw: any): any => {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return parseSafeJson(trimmed);
      } catch {
        return raw;
      }
    }
  }
  return raw;
};

const serializeWsPayload = (data: any): any => {
  if (typeof data === 'string' || data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
    return data;
  }
  return JSON.stringify(data);
};

const _inMemoryWsTopics = new WeakMap<object, Map<string, Set<any>>>();

const getAppWsTopics = (app: any): Map<string, Set<any>> => {
  if (!app || typeof app !== 'object') return new Map();
  let topics = _inMemoryWsTopics.get(app);
  if (!topics) {
    topics = new Map();
    _inMemoryWsTopics.set(app, topics);
  }
  return topics;
};

/** BareJS exported `createInMemoryWsClient`. */
export const createInMemoryWsClient = <In = any, Out = In>(
  app: any,
  url: string,
  headers?: Record<string, string>
): BareWsClient<In, Out> => {
  const msgListeners = new Set<(data: In) => void>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  let readyState = 0; // CONNECTING
  let opened = false;
  const pendingQueue: any[] = [];

  const wsRoutes: Map<string, any> | undefined = app?.wsRoutes;
  const matched = wsRoutes && wsRoutes.size > 0 ? matchWsRoute(wsRoutes, url) : undefined;
  const matchedHandler: any = matched ? matched.handler : null;
  const matchedParams: Record<string, string> = matched?.params || {};

  let cleanupTopics: () => void = () => {};
  const closeSocket = (code = 1000, reason = '') => {
    if (readyState === 3) return;
    readyState = 3;
    pendingQueue.length = 0;
    cleanupTopics();
    if (opened) {
      matchedHandler?.close?.(serverWs, code, reason);
    }
    for (const cb of closeListeners) cb(code, reason);
  };

  const serverWs: any = {
    data: matchedHandler ? { ...matchedHandler, params: matchedParams } : { params: matchedParams },
    send(payload: any) {
      if (readyState !== 1) return;
      const decoded = parseWsPayload(payload);
      for (const cb of msgListeners) cb(decoded);
    },
    close: closeSocket
  };
  cleanupTopics = attachWsPubSub(getAppWsTopics(app), serverWs);

  queueMicrotask(async () => {
    if (readyState !== 0) return;
    if (!matchedHandler) {
      serverWs.close(1002, 'WS_NOT_FOUND');
      return;
    }
    try {
      const result = await app._authorizeWs(matched, new Request(new URL(url, 'http://localhost').href, { headers }));
      if (!result.ok) {
        const body = await result.response.json().catch(() => null);
        serverWs.close(1008, body?.code || 'WS_UPGRADE_INVALID');
        return;
      }
      serverWs.data = result.data;
    } catch {
      serverWs.close(1008, 'WS_UPGRADE_INVALID');
      return;
    }
    if (readyState !== 0) return;
    readyState = 1; // OPEN
    for (const cb of openListeners) {
      if (readyState !== 1) break;
      cb();
    }
    if (readyState !== 1) return;
    matchedHandler.open?.(serverWs);
    if (readyState !== 1) return;
    opened = true;
    if (pendingQueue.length > 0) {
      const queued = pendingQueue.splice(0, pendingQueue.length);
      for (let i = 0; i < queued.length; i++) {
        if (readyState !== 1) break;
        matchedHandler.message?.(serverWs, queued[i]);
      }
    }
  });

  return {
    get readyState() { return readyState; },
    send(data: Out) {
      if (readyState === 3) throw new Error('WebSocket is closed');
      const serialized = serializeWsPayload(data);
      if (readyState === 0 || !opened) {
        pendingQueue.push(serialized);
        return;
      }
      matchedHandler?.message?.(serverWs, serialized);
    },
    onMessage(cb) {
      msgListeners.add(cb);
      return () => msgListeners.delete(cb);
    },
    onOpen(cb) {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    close: closeSocket
  };
};

/** BareJS exported `createNetworkWsClient`. */
export const createNetworkWsClient = <In = any, Out = In>(url: string): BareWsClient<In, Out> => {
  const wsUrl = url.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  const socket = new WebSocket(wsUrl);
  const msgListeners = new Set<(data: In) => void>();
  const openListeners = new Set<() => void>();
  const closeListeners = new Set<(code: number, reason: string) => void>();
  /** Sent before the connection was open. A `WebSocket` throws for those, the in-memory client keeps them. */
  let pending: any[] = [];
  let closeEmitted = false;
  const emitClose = (code: number, reason: string) => {
    if (closeEmitted) return;
    closeEmitted = true;
    pending = [];
    for (const cb of closeListeners) cb(code, reason);
  };

  socket.onmessage = (ev) => {
    const decoded = parseWsPayload(ev.data);
    for (const cb of msgListeners) cb(decoded);
  };
  socket.onopen = () => {
    for (const data of pending) socket.send(data);
    pending = [];
    for (const cb of openListeners) cb();
  };
  socket.onclose = (ev) => {
    emitClose(ev.code || 1006, ev.reason);
  };
  socket.onerror = () => {
    queueMicrotask(() => {
      if (!closeEmitted && socket.readyState !== 1) {
        emitClose(1006, 'WebSocket connection failed');
      }
    });
  };

  return {
    get readyState() { return socket.readyState; },
    send(data: Out) {
      const serialized = serializeWsPayload(data);
      if (socket.readyState === 0) pending.push(serialized);
      else socket.send(serialized);
    },
    onMessage(cb) {
      msgListeners.add(cb);
      return () => msgListeners.delete(cb);
    },
    onOpen(cb) {
      openListeners.add(cb);
      return () => openListeners.delete(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
      return () => closeListeners.delete(cb);
    },
    close(code?: number, reason?: string) {
      socket.close(code, reason);
    }
  };
};
