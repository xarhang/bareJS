/**
 * Web Crypto HMAC-SHA256 webhook verification (`verifyWebhook`) and retrying dispatcher (`sendWebhook`).
 *
 * @module
 */

import type { Context, Middleware, Next } from '../core/context';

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

const hmacSha256Hex = async (secret: string, message: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    'raw',
    _enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, _enc.encode(message));
  return toHex(new Uint8Array(sig));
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
  const signature = await hmacSha256Hex(secret, `${timestampSec}.${rawBody}`);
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
  const secrets = (Array.isArray(options.secret) ? options.secret : [options.secret]).filter(
    (s): s is string => typeof s === 'string' && s.length > 0
  );
  if (secrets.length === 0) {
    throw new Error('[BareJS Webhooks] verifyWebhook requires at least one non-empty secret');
  }
  const headerName = (options.header ?? 'x-bare-signature').toLowerCase();
  const format = options.format ?? (headerName === 'x-hub-signature-256' ? 'sha256-prefix' : 'timestamped');
  const toleranceSec = options.toleranceSec ?? 300;
  const maxBytes = options.maxBytes ?? 1_048_576;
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

    let rawBody = '';
    if (ctx.req.body) {
      const reader = ctx.req.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            total += value.byteLength;
            if (total > maxBytes) {
              await reader.cancel().catch(() => {});
              return ctx.status(413).json({ status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Payload Too Large' });
            }
            chunks.push(value);
          }
        }
      } finally {
        try { reader.releaseLock(); } catch {}
      }
      const merged = new Uint8Array(total);
      let off = 0;
      for (let i = 0; i < chunks.length; i++) {
        merged.set(chunks[i]!, off);
        off += chunks[i]!.byteLength;
      }
      rawBody = new TextDecoder().decode(merged);
    } else {
      rawBody = await ctx.req.text();
      if (_enc.encode(rawBody).byteLength > maxBytes) {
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
      const signedPayload = `${ts}.${rawBody}`;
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
        const expected = await hmacSha256Hex(sec, rawBody);
        if (timingSafeEqualStr(expected, candidate)) {
          valid = true;
          break;
        }
      }
    }

    if (!valid) {
      return ctx.status(401).json({ status: 'error', code: 'WEBHOOK_SIGNATURE_INVALID', message: 'Invalid webhook signature' });
    }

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

/**
 * Signs and dispatches an outgoing webhook with automatic exponential backoff retries
 * on network errors, 429, and 5xx responses.
 */
export const sendWebhook = async (
  url: string,
  payload: unknown,
  options: SendWebhookOptions
): Promise<{ ok: boolean; status: number; attempts: number }> => {
  const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const headerName = options.header ?? 'x-bare-signature';
  const retries = Math.max(0, options.retries ?? 3);
  const backoffMs = Math.max(1, options.backoffMs ?? 200);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 10_000);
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
      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(timeoutMs) : undefined
      });
      lastStatus = res.status;
      try { await res.body?.cancel(); } catch {}
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return { ok: res.ok, status: res.status, attempts: attempt };
      }
    } catch {
      lastStatus = 0;
    }
    if (attempt <= retries) {
      await new Promise((r) => setTimeout(r, backoffMs * Math.pow(2, attempt - 1)));
    }
  }
  return { ok: false, status: lastStatus, attempts: retries + 1 };
};
