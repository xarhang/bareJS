/**
 * AWS Lambda adapter (`awsLambda` / `handle`) for API Gateway v1, HTTP API v2, and ALB.
 *
 * @module
 */

import { isValidHostHeader } from '../core/proxy-ip';

/** Configuration and type contract for `LambdaEvent`. */
export interface LambdaEvent {
  // API Gateway HTTP API v2
  version?: string;
  rawPath?: string;
  rawQueryString?: string;
  cookies?: string[];
  requestContext?: {
    http?: { method?: string; path?: string; sourceIp?: string };
    identity?: { sourceIp?: string };
    domainName?: string;
  };
  // API Gateway REST API v1 & ALB
  httpMethod?: string;
  path?: string;
  queryStringParameters?: Record<string, string | undefined> | null;
  multiValueQueryStringParameters?: Record<string, string[] | undefined> | null;
  headers?: Record<string, string | undefined> | null;
  multiValueHeaders?: Record<string, string[] | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
}

/** Configuration and type contract for `LambdaResult`. */
export interface LambdaResult {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  multiValueHeaders?: Record<string, string[]>;
  body: string;
  isBase64Encoded: boolean;
}

/** Configuration and type contract for `FetchableApp`. */
export interface FetchableApp {
  fetch(req: Request, ...args: any[]): Response | Promise<Response>;
}

const TEXT_MIME_RE = /^(text\/|application\/(json|xml|javascript|xhtml\+xml|x-www-form-urlencoded)|.*\+(json|xml))/i;

const isBinaryResponse = (headers: Headers): boolean => {
  const enc = headers.get('content-encoding');
  if (enc && enc !== 'identity') return true;
  const ct = (headers.get('content-type') || '').split(';', 1)[0]!.trim();
  if (!ct) return false;
  return !TEXT_MIME_RE.test(ct);
};

const toBase64 = (bytes: Uint8Array): string => {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
};

const fromBase64 = (b64: string): Uint8Array => {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/**
 * Optional AWS Lambda adapter for BareJS (`import { awsLambda, handle } from 'barejs/aws-lambda'`).
 * Supports API Gateway HTTP API (v2), REST API (v1), and Application Load Balancer (ALB) events
 * with zero dependencies and zero impact on core bundle size.
 */
export const awsLambda = (app: FetchableApp): ((event: LambdaEvent) => Promise<LambdaResult>) => {
  return async (event: LambdaEvent): Promise<LambdaResult> => {
    const isV2 = event.version === '2.0' || Boolean(event.requestContext?.http);
    const method = (event.requestContext?.http?.method || event.httpMethod || 'GET').toUpperCase();
    const path = event.rawPath || event.requestContext?.http?.path || event.path || '/';

    let queryString = event.rawQueryString ?? '';
    if (!queryString) {
      const sp = new URLSearchParams();
      if (event.multiValueQueryStringParameters) {
        for (const [k, vals] of Object.entries(event.multiValueQueryStringParameters)) {
          if (!vals) continue;
          for (const v of vals) sp.append(k, v);
        }
      }
      if (event.queryStringParameters) {
        for (const [k, v] of Object.entries(event.queryStringParameters)) {
          if (v !== undefined && !sp.has(k)) sp.append(k, v);
        }
      }
      queryString = sp.toString();
    }

    const headers = new Headers();
    const seenHeaders = new Set<string>();
    try {
      if (event.multiValueHeaders) {
        for (const [k, vals] of Object.entries(event.multiValueHeaders)) {
          if (!vals) continue;
          seenHeaders.add(k.toLowerCase());
          for (const v of vals) headers.append(k, v);
        }
      }
      if (event.headers) {
        for (const [k, v] of Object.entries(event.headers)) {
          if (v !== undefined && !seenHeaders.has(k.toLowerCase())) headers.set(k, v);
        }
      }
      if (event.cookies && event.cookies.length > 0 && !headers.has('cookie')) {
        headers.set('cookie', event.cookies.join('; '));
      }
    } catch {
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'error', message: 'Bad Request' }),
        isBase64Encoded: false
      };
    }

    const host = (headers.get('host') || event.requestContext?.domainName || 'localhost').split(',')[0]!.trim();
    if (!isValidHostHeader(host)) {
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'error', message: 'Bad Request' }),
        isBase64Encoded: false
      };
    }
    const rawProto = (headers.get('x-forwarded-proto') || 'https').split(',')[0]!.trim().toLowerCase();
    const proto = rawProto === 'http' || rawProto === 'https' ? rawProto : 'https';
    const url = `${proto}://${host}${path.startsWith('/') ? path : '/' + path}${queryString ? '?' + queryString : ''}`;

    const init: RequestInit = { method, headers };
    if (event.body != null && method !== 'GET' && method !== 'HEAD') {
      if (event.isBase64Encoded) {
        const cleaned = event.body.replace(/\s+/g, '');
        if (cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
          return {
            statusCode: 400,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ status: 'error', message: 'Invalid base64 body' }),
            isBase64Encoded: false
          };
        }
        init.body = fromBase64(cleaned) as any;
      } else {
        init.body = event.body;
      }
    }

    const sourceIp =
      event.requestContext?.http?.sourceIp ||
      event.requestContext?.identity?.sourceIp ||
      undefined;

    let webReq: Request;
    try {
      webReq = new Request(url, init);
    } catch {
      return {
        statusCode: 400,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'error', message: 'Bad Request' }),
        isBase64Encoded: false
      };
    }

    const res = await app.fetch(webReq, sourceIp);

    const outHeaders: Record<string, string> = {};
    const cookies: string[] = [];
    const multiValueHeaders: Record<string, string[]> = {};

    const rawSetCookies = typeof (res.headers as any).getSetCookie === 'function'
      ? ((res.headers as any).getSetCookie() as string[])
      : [];

    res.headers.forEach((v, k) => {
      const lower = k.toLowerCase();
      if (lower === 'set-cookie') {
        if (rawSetCookies.length === 0) cookies.push(v);
        return;
      }
      outHeaders[lower] = v;
    });
    if (rawSetCookies.length > 0) cookies.push(...rawSetCookies);

    const binary = isBinaryResponse(res.headers);
    const body = binary
      ? toBase64(new Uint8Array(await res.arrayBuffer()))
      : await res.text();

    if (isV2) {
      return {
        statusCode: res.status,
        headers: outHeaders,
        ...(cookies.length > 0 ? { cookies } : {}),
        body,
        isBase64Encoded: binary
      };
    }

    if (cookies.length > 0) {
      multiValueHeaders['set-cookie'] = cookies;
    }
    return {
      statusCode: res.status,
      headers: outHeaders,
      ...(cookies.length > 0 ? { multiValueHeaders } : {}),
      body,
      isBase64Encoded: binary
    };
  };
};

/** BareJS exported `handle`. */
export const handle = awsLambda;
