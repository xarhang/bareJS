/**
 * Web Crypto HMAC-SHA256 webhook verification (`verifyWebhook`) and retrying dispatcher (`sendWebhook`).
 *
 * @module
 */

import { checkLimits } from '../core/check-limit';
import { ChunkList } from '../core/read-body';
import type { Context, Middleware, Next } from '../core/context';
import { requireSecret } from '../core/web-crypto';
import { timerMs } from '../core/clock';

/** Configuration and type contract for `VerifyWebhookOptions`. */
export interface VerifyWebhookOptions {
  /** Shared HMAC-SHA256 signing secret (or array of secrets for zero-downtime key rotation). */
  secret: string | string[];
  /** Signature header name (default: `'x-bare-signature'`, also works with `'stripe-signature'` or `'x-hub-signature-256'`). */
  header?: string;
  /** Signature format: `'timestamped'` (`t=<sec>,v1=<hex>`, Stripe/BareJS default), `'sha256-prefix'` (`sha256=<hex>`, GitHub), or `'hex'` (raw hex). */
  format?: 'timestamped' | 'sha256-prefix' | 'hex';
  /** Maximum allowed clock skew / replay window in seconds for `'timestamped'` signatures (default: `300`). */
  toleranceSec?: number;
  /** Maximum webhook payload size in bytes (default: `1_048_576` / 1MB). */
  maxBytes?: number;
  /** Parse verified raw body as JSON and assign to `ctx.body` (default: `true`). */
  parseJson?: boolean;
}

/** Configuration and type contract for `SendWebhookOptions`. */
export interface SendWebhookOptions {
  /** Shared HMAC-SHA256 signing secret. */
  secret: string;
  /** Signature header name (default: `'x-bare-signature'`). */
  header?: string;
  /** Additional HTTP headers to include. */
  headers?: Record<string, string>;
  /** Retry attempts on network errors or 5xx/429 responses (default: `3`). */
  retries?: number;
  /** Initial backoff delay in ms (default: `200`). */
  backoffMs?: number;
  /** Per-attempt timeout in ms (default: `10_000`). */
  timeoutMs?: number;
  /** Custom fetch implementation (useful for testing). */
  fetchImpl?: typeof fetch;
  /** Allow following HTTP 3xx redirects (default: `false`, uses `redirect: 'manual'` to avoid leaking HMAC/body). */
  allowRedirects?: boolean;
  /**
   * Allow sending webhooks to loopback/private/link-local/metadata IPs & hosts (default: `false` when using global `fetch`).
   * On Bun, Node.js and Deno every hostname is resolved once per attempt, all its addresses are checked, and the
   * connection goes to a checked address, so a changing DNS answer cannot redirect it. Redirects are checked the same way.
   * These requests do not use `HTTP_PROXY`. With your own `fetchImpl`, names are checked but the connection is yours.
   */
  allowPrivateIps?: boolean;
}

const _enc = new TextEncoder();

const toHex = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
};

const timingSafeEqualStr = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
};

const hmacSha256Hex = async (secret: string, message: Uint8Array<ArrayBuffer>): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    _enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, message);
  return toHex(new Uint8Array(sig));
};

/** `<timestamp>.<body>` as bytes. */
const timestamped = (timestampSec: number, body: Uint8Array): Uint8Array<ArrayBuffer> => {
  const prefix = _enc.encode(`${timestampSec}.`);
  const out = new Uint8Array(prefix.byteLength + body.byteLength);
  out.set(prefix);
  out.set(body, prefix.byteLength);
  return out;
};

/**
 * Signs a raw webhook payload using HMAC-SHA256 (`t=<unixSec>,v1=<hex>`).
 * Pure Web Crypto — works identically on Bun, Node.js, Deno, and Cloudflare Workers.
 */
export const signWebhookPayload = async (
  rawBody: string,
  secret: string,
  timestampSec: number = Math.floor(Date.now() / 1000)
): Promise<{ timestamp: number; signature: string; header: string }> => {
  const signature = await hmacSha256Hex(requireSecret(secret, '[BareJS Webhooks]'), timestamped(timestampSec, _enc.encode(rawBody)));
  return {
    timestamp: timestampSec,
    signature,
    header: `t=${timestampSec},v1=${signature}`
  };
};

/**
 * Zero-dependency HMAC-SHA256 webhook verification middleware with constant-time comparison,
 * timestamp replay protection, secret rotation, and raw-body preservation (`ctx.get('rawBody')`).
 */
export const verifyWebhook = (options: VerifyWebhookOptions): Middleware => {
  // An empty rotation slot is normal; anything else that is not a string is a mistake
  const secrets = (Array.isArray(options.secret) ? options.secret : [options.secret])
    .filter((s) => s !== undefined && s !== null && s !== '')
    .map((s) => requireSecret(s, '[BareJS Webhooks]'));
  if (secrets.length === 0) {
    throw new Error('[BareJS Webhooks] verifyWebhook requires at least one non-empty secret');
  }
  const headerName = (options.header ?? 'x-bare-signature').toLowerCase();
  const format = options.format ?? (headerName === 'x-hub-signature-256' ? 'sha256-prefix' : 'timestamped');
  const toleranceSec = options.toleranceSec ?? 300;
  const maxBytes = options.maxBytes ?? 1_048_576;
  checkLimits('verifyWebhook()', { toleranceSec, maxBytes });
  const parseJson = options.parseJson ?? true;

  return async (ctx: Context, next: Next) => {
    const sigHeader = ctx.req.headers.get(headerName)?.trim();
    if (!sigHeader) {
      return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_MISSING', message: `Missing ${headerName} header` });
    }
    if (sigHeader.length > 4096) {
      return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_INVALID', message: 'Malformed webhook signature' });
    }

    const clHeader = ctx.req.headers.get('content-length');
    if (clHeader !== null) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        return ctx.status(413).json({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' });
      }
    }

    // The HMAC covers the received bytes: decoding first would drop a byte order mark and merge invalid UTF-8
    let bytes: Uint8Array<ArrayBuffer>;
    if (ctx.req.body) {
      const reader = ctx.req.body.getReader();
      const chunks = new ChunkList();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            if (chunks.size + value.byteLength > maxBytes) {
              await reader.cancel().catch(() => {});
              return ctx.status(413).json({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' });
            }
            chunks.add(value);
          }
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      bytes = chunks.bytes() as Uint8Array<ArrayBuffer>;
    } else {
      bytes = new Uint8Array(await ctx.req.arrayBuffer());
      if (bytes.byteLength > maxBytes) {
        return ctx.status(413).json({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' });
      }
    }

    let valid = false;

    if (format === 'timestamped') {
      let ts = NaN;
      const v1Sigs: string[] = [];
      for (const part of sigHeader.split(',')) {
        const eq = part.indexOf('=');
        if (eq === -1) continue;
        const k = part.slice(0, eq).trim();
        const v = part.slice(eq + 1).trim();
        if (k === 't') {
          ts = /^\d+$/.test(v) ? Number(v) : NaN;
        } else if (k === 'v1' && v) {
          if (v1Sigs.length >= 16) {
            return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_INVALID', message: 'Malformed webhook signature' });
          }
          v1Sigs.push(v.toLowerCase());
        }
      }
      if (!Number.isSafeInteger(ts) || v1Sigs.length === 0) {
        return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_INVALID', message: 'Malformed webhook signature' });
      }
      const nowSec = Math.floor(Date.now() / 1000);
      if (toleranceSec > 0 && Math.abs(nowSec - ts) > toleranceSec) {
        return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_TIMESTAMP_EXPIRED', message: 'Webhook timestamp outside tolerance window' });
      }
      const signedPayload = timestamped(ts, bytes);
      for (const sec of secrets) {
        const expected = await hmacSha256Hex(sec, signedPayload);
        for (const candidate of v1Sigs) {
          if (timingSafeEqualStr(expected, candidate)) {
            valid = true;
            break;
          }
        }
        if (valid) break;
      }
    } else {
      let candidate: string;
      if (format === 'sha256-prefix') {
        if (!/^sha256=/i.test(sigHeader)) {
          return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_INVALID', message: 'Malformed webhook signature' });
        }
        candidate = sigHeader.slice(7).toLowerCase();
      } else {
        candidate = sigHeader.toLowerCase();
      }
      for (const sec of secrets) {
        const expected = await hmacSha256Hex(sec, bytes);
        if (timingSafeEqualStr(expected, candidate)) {
          valid = true;
          break;
        }
      }
    }

    if (!valid) {
      return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_INVALID', message: 'Invalid webhook signature' });
    }

    const rawBody = new TextDecoder().decode(bytes);
    ctx.set('rawBody', rawBody);
    if (parseJson && rawBody.length > 0) {
      try {
        ctx.body = JSON.parse(rawBody, (k, v) =>
          k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v
        );
      } catch {
        return ctx.status(400).json({ status: 'error', code: 'INVALID_JSON', message: 'Malformed JSON webhook body' });
      }
    }

    return next?.();
  };
};

const isPrivateIpv4 = (a: number, b: number, c: number, d: number): boolean => {
  if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
};

const parseIpv6Groups = (raw: string): number[] | null => {
  let addr = raw;
  const lastColon = addr.lastIndexOf(':');
  if (lastColon !== -1 && addr.slice(lastColon + 1).includes('.')) {
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr.slice(lastColon + 1));
    if (!v4) return null;
    const [a, b, c, d] = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (a > 255 || b > 255 || c > 255 || d > 255) return null;
    addr = `${addr.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const parsePart = (p: string): number[] | null => {
    if (!p) return [];
    const segs = p.split(':');
    const out: number[] = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/i.test(s)) return null;
      out.push(parseInt(s, 16));
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  if (!left) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1]!);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
};

const isPrivateOrReservedHost = (rawHostname: string): boolean => {
  let host = rawHostname.trim().toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const pct = host.indexOf('%');
  if (pct !== -1) host = host.slice(0, pct);
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'metadata.google.internal') {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    return isPrivateIpv4(Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4]));
  }
  if (host.includes(':')) {
    const g = parseIpv6Groups(host);
    if (!g) return true;
    const isZero = (start: number, end: number) => {
      for (let i = start; i < end; i++) if (g[i] !== 0) return false;
      return true;
    };
    if (isZero(0, 8)) return true; // ::
    if (isZero(0, 7) && g[7] === 1) return true; // ::1
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    // ::ffff:0:0/96 IPv4-mapped, ::0:0/96 IPv4-compatible, or ::ffff:0:0:0/96 SIIT IPv4-translated (RFC 2765)
    if ((isZero(0, 5) && g[5] === 0xffff) || isZero(0, 6) || (isZero(0, 4) && g[4] === 0xffff && g[5] === 0)) {
      return isPrivateIpv4(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
    }
    // 64:ff9b::/96 NAT64 (RFC 6052) and 64:ff9b:1::/48 local-use NAT64 (RFC 8215)
    if (g[0] === 0x0064 && g[1] === 0xff9b) {
      if (g[2] === 0x0001) return true;
      if (isZero(2, 6)) {
        return isPrivateIpv4(g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff);
      }
    }
    // 100::/64 discard-only prefix (RFC 6666)
    if (g[0] === 0x0100 && isZero(1, 4)) return true;
    // 2002::/16 6to4
    if (g[0] === 0x2002) {
      return isPrivateIpv4(g[1]! >> 8, g[1]! & 0xff, g[2]! >> 8, g[2]! & 0xff);
    }
    // 2001:0000::/32 Teredo (embedded client IPv4 is bitwise inverted in g[6..7])
    if (g[0] === 0x2001 && g[1] === 0x0000) {
      const inv6 = (~g[6]!) & 0xffff;
      const inv7 = (~g[7]!) & 0xffff;
      return isPrivateIpv4(inv6 >> 8, inv6 & 0xff, inv7 >> 8, inv7 & 0xff);
    }
    return false;
  }
  return false;
};

type NodeNet = { dns: any; http: any; https: any };

const loadNodeModule = (name: string): Promise<any> => {
  const proc = (globalThis as any).process;
  // `getBuiltinModule` is missing before Node.js 20.16; the variable keeps bundlers from resolving the import
  const id = `node:${name}`;
  return Promise.resolve(proc.getBuiltinModule ? proc.getBuiltinModule(id) : import(id));
};

/**
 * DNS and HTTP modules, or `undefined` on edge runtimes, which have no DNS API. Cloudflare Workers can expose
 * `node:dns`, but its requests cannot reach private networks.
 */
const loadNodeNet = async (): Promise<NodeNet | undefined> => {
  const g = globalThis as any;
  if (!g.process?.versions?.node || g.navigator?.userAgent === 'Cloudflare-Workers') return undefined;
  const [dns, http, https] = await Promise.all(['dns/promises', 'http', 'https'].map(loadNodeModule));
  return { dns, http, https };
};

/** Rejects when `signal` aborts first; `dns.lookup()` cannot be cancelled. */
const withSignal = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });

const blockedError = (hostname: string): Error =>
  Object.assign(new Error(`[BareJS Webhooks] Blocked webhook request to private/loopback host: ${hostname}`), { blocked: true });

/** `URL` writes every IPv4 address like this. Other names of digits and dots, such as `0..`, need a DNS answer to check. */
const IPV4_RE = /^\d+\.\d+\.\d+\.\d+$/;

/** Addresses of `hostname`. Throws a blocked error when the name or any of its addresses is private. */
const resolvePublic = async (hostname: string, net: NodeNet | undefined, signal: AbortSignal): Promise<string[]> => {
  if (isPrivateOrReservedHost(hostname)) throw blockedError(hostname);
  if (hostname.startsWith('[')) return [hostname.slice(1, -1)];
  if (IPV4_RE.test(hostname) || !net) return [hostname];
  const found: Array<{ address: string }> = await withSignal(net.dns.lookup(hostname, { all: true }), signal);
  // Without an address the request would go to localhost
  if (found.length === 0) throw new Error(`[BareJS Webhooks] No address found for ${hostname}`);
  if (found.some((a) => isPrivateOrReservedHost(a.address))) throw blockedError(hostname);
  return found.map((a) => a.address);
};

type WebhookReply = { status: number; location: string | null };

/** POSTs to exactly `address`, while TLS and the `Host` header still use the hostname of `url`. */
const requestAddress = (
  net: NodeNet,
  url: URL,
  address: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal }
): Promise<WebhookReply> =>
  new Promise((resolve, reject) => {
    const isTls = url.protocol === 'https:';
    const isIp = url.hostname.startsWith('[') || IPV4_RE.test(url.hostname);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(init.headers)) headers[name.toLowerCase()] = value;
    delete headers['transfer-encoding'];
    headers.host = url.host;
    if (init.body !== undefined) headers['content-length'] = String(_enc.encode(init.body).byteLength);
    const req = (isTls ? net.https : net.http).request(
      {
        host: address,
        port: url.port || (isTls ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: init.method,
        headers,
        agent: false,
        signal: init.signal,
        ...(isTls && !isIp ? { servername: url.hostname.replace(/\.$/, '') } : {})
      },
      (res: any) => {
        res.on('error', () => {});
        resolve({ status: res.statusCode ?? 0, location: res.headers.location ?? null });
        res.destroy();
      }
    );
    // Without this listener a `101` reply closes the socket and the promise never settles
    req.on('upgrade', (res: any, socket: any) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, location: null });
    });
    req.on('close', () => reject(new Error('[BareJS Webhooks] Connection closed before a response')));
    req.on('error', reject);
    req.end(init.body);
  });

/** Only a failure to connect may move on to the next address: after that, the receiver may have the request. */
const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ConnectionRefused']);

const MAX_REDIRECTS = 5;

/** Sends one attempt, checking the target host and that of every redirect. */
const sendChecked = async (
  target: URL,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  options: SendWebhookOptions
): Promise<WebhookReply> => {
  const net = await loadNodeNet();
  let url = target;
  let init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal } =
    { method: 'POST', headers, body, signal };
  for (let hop = 0; ; hop++) {
    const addresses = await resolvePublic(url.hostname, net, signal);
    let reply: WebhookReply | undefined;
    if (options.fetchImpl || !net) {
      const res = await (options.fetchImpl ?? fetch)(url.href, { ...init, redirect: 'manual' });
      reply = { status: res.status, location: res.headers.get('location') };
      try { await res.body?.cancel(); } catch {}
    } else {
      for (let i = 0; !reply; i++) {
        try {
          reply = await requestAddress(net, url, addresses[i]!, init);
        } catch (err: any) {
          if (i === addresses.length - 1 || !CONNECT_ERRORS.has(err?.code)) throw err;
        }
      }
    }
    const isRedirect = [301, 302, 303, 307, 308].includes(reply.status);
    if (!options.allowRedirects || !isRedirect || reply.location === null) return reply;
    if (hop === MAX_REDIRECTS) throw new Error('[BareJS Webhooks] Too many redirects');
    const next = new URL(reply.location, url);
    if (next.protocol !== 'http:' && next.protocol !== 'https:') throw blockedError(next.href);
    const kept = Object.entries(init.headers).filter(([name]) => {
      const n = name.toLowerCase();
      if (next.origin !== url.origin && ['authorization', 'cookie', 'proxy-authorization', 'host'].includes(n)) return false;
      return reply!.status >= 307 || !n.startsWith('content-');
    });
    init = { ...init, headers: Object.fromEntries(kept) };
    if (reply.status < 307) init = { method: 'GET', headers: init.headers, signal };
    url = next;
  }
};

/**
 * Signs and dispatches an outgoing webhook with automatic exponential backoff retries
 * on network errors, 429, and 5xx responses.
 */
export const sendWebhook = async (
  url: string,
  payload: unknown,
  options: SendWebhookOptions
): Promise<{ ok: boolean; status: number; attempts: number }> => {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error('[BareJS Webhooks] Invalid webhook URL');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error('[BareJS Webhooks] Webhook URL must use http: or https: protocol');
  }
  const shouldBlockPrivate =
    options.allowPrivateIps === false || (options.allowPrivateIps !== true && !options.fetchImpl);
  if (shouldBlockPrivate && isPrivateOrReservedHost(parsedUrl.hostname)) throw blockedError(parsedUrl.hostname);

  requireSecret(options.secret, '[BareJS Webhooks]');
  const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const headerName = options.header ?? 'x-bare-signature';
  checkLimits('sendWebhook()', { retries: options.retries, backoffMs: options.backoffMs, timeoutMs: options.timeoutMs });
  const retries = Math.max(0, options.retries ?? 3);
  const backoffMs = Math.max(1, options.backoffMs ?? 200);
  const timeoutMs = Math.min(Math.max(100, options.timeoutMs ?? 10_000), 2 ** 31 - 1); // The longest timer that every engine takes
  const redirectMode: 'follow' | 'manual' = options.allowRedirects ? 'follow' : 'manual';
  const doFetch = options.fetchImpl ?? fetch;

  let lastStatus = 0;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const signed = await signWebhookPayload(rawBody, options.secret);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...(options.headers ?? {}),
      [headerName]: signed.header
    };
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      let status: number;
      if (shouldBlockPrivate) {
        status = (await sendChecked(parsedUrl, headers, rawBody, signal, options)).status;
      } else {
        const res = await doFetch(url, { method: 'POST', headers, body: rawBody, redirect: redirectMode, signal });
        status = res.status;
        try { await res.body?.cancel(); } catch {}
      }
      lastStatus = status;
      if (status >= 200 && status < 500 && status !== 429) {
        return { ok: status < 300, status, attempts: attempt };
      }
    } catch (err: any) {
      if (err?.blocked) throw err;
      lastStatus = 0;
    }
    if (attempt <= retries) {
      await new Promise((r) => setTimeout(r, timerMs(backoffMs * Math.pow(2, attempt - 1))));
    }
  }
  return { ok: false, status: lastStatus, attempts: retries + 1 };
};
