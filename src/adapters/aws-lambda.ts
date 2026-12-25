/**
 * AWS Lambda adapter (`awsLambda` / `handle`) for API Gateway v1, HTTP API v2, and ALB.
 *
 * @module
 */

import { isValidHostHeader } from '../core/proxy-ip';
import { isUtf8Text } from '../core/content-type';
import { readsForm } from '../utils/form-params';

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
    elb?: { targetGroupArn?: string };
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

/** The address that connected to the load balancer: an ALB event only has it as the last `X-Forwarded-For` entry. */
const albSourceIp = (xff: string | null): string | undefined => {
  const last = (xff ?? '').split(',').pop()!.trim();
  const m = /^\[(.+)\](?::\d+)?$/.exec(last) ?? /^(\d+(?:\.\d+){3}):\d+$/.exec(last);
  return (m ? m[1] : last) || undefined;
};

/** `set-cookie`, `Set-cookie`, `sEt-cookie`, … */
const cookieHeaderName = (index: number): string => {
  let bit = 0;
  return 'set-cookie'.replace(/[a-z]/g, (c) => ((index >> bit++) & 1 ? c.toUpperCase() : c));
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
    const rawPathInput = event.rawPath || event.requestContext?.http?.path || event.path || '/';
    const hashIdx = rawPathInput.indexOf('#');
    const pathNoHash = hashIdx === -1 ? rawPathInput : rawPathInput.slice(0, hashIdx);
    const qIdx = pathNoHash.indexOf('?');
    const path = qIdx === -1 ? pathNoHash : (pathNoHash.slice(0, qIdx) || '/');
    const pathQuery = qIdx === -1 ? '' : pathNoHash.slice(qIdx + 1);

    let extraQuery = event.rawQueryString ?? '';
    if (extraQuery) {
      const eqHash = extraQuery.indexOf('#');
      if (eqHash !== -1) extraQuery = extraQuery.slice(0, eqHash);
    } else {
      const sp = new URLSearchParams();
      // A load balancer passes the query on as it was sent, API Gateway decodes it
      const isAlb = Boolean(event.requestContext?.elb);
      const raw: string[] = [];
      const append = (k: string, v: string) => {
        if (isAlb) raw.push(`${k}=${v}`.replace(/[#\s]/g, encodeURIComponent));
        else sp.append(k, v);
      };
      if (event.multiValueQueryStringParameters) {
        for (const [k, vals] of Object.entries(event.multiValueQueryStringParameters)) {
          if (!vals) continue;
          for (const v of vals) append(k, v);
        }
      }
      if (event.queryStringParameters) {
        for (const [k, v] of Object.entries(event.queryStringParameters)) {
          if (v !== undefined && !event.multiValueQueryStringParameters?.[k]) append(k, v);
        }
      }
      extraQuery = isAlb ? raw.join('&') : sp.toString();
    }
    const queryString = pathQuery
      ? (extraQuery ? `${pathQuery}&${extraQuery}` : pathQuery)
      : extraQuery;

    const badRequest = (): LambdaResult => ({
      statusCode: 400,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'error', message: 'Bad Request' }),
      isBase64Encoded: false
    });

    const headers = new Headers();
    const seenHeaders = new Set<string>();
    let multiHostCount = 0;
    let singleHostCount = 0;
    try {
      if (event.multiValueHeaders) {
        for (const [k, vals] of Object.entries(event.multiValueHeaders)) {
          if (!vals) continue;
          const lower = k.toLowerCase();
          if (lower === 'host') {
            multiHostCount += vals.length;
            if (multiHostCount > 1) return badRequest();
          }
          seenHeaders.add(lower);
          for (const v of vals) headers.append(k, v);
        }
      }
      if (event.headers) {
        for (const [k, v] of Object.entries(event.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (lower === 'host') {
            singleHostCount++;
            if (singleHostCount > 1) return badRequest();
          }
          if (!seenHeaders.has(lower)) headers.set(k, v);
        }
      }
      if (event.cookies && event.cookies.length > 0 && !headers.has('cookie')) {
        headers.set('cookie', event.cookies.join('; '));
      }
    } catch {
      return badRequest();
    }

    const rawHost = headers.get('host');
    if (rawHost !== null && rawHost.includes(',')) {
      return badRequest();
    }
    const host = (rawHost || event.requestContext?.domainName || 'localhost').trim();
    if (!isValidHostHeader(host)) {
      return badRequest();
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
      (event.requestContext?.elb ? albSourceIp(headers.get('x-forwarded-for')) : undefined);

    let webReq: Request;
    try {
      webReq = readsForm(new Request(url, init));
    } catch {
      return badRequest();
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

    const bytes = new Uint8Array(await res.arrayBuffer());
    // Lambda takes the body as a string, so bytes that are not UTF-8 text need base64
    const binary = isBinaryResponse(res.headers) || !isUtf8Text(bytes);
    const body = binary ? toBase64(bytes) : new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);

    if (isV2) {
      return {
        statusCode: res.status,
        headers: outHeaders,
        ...(cookies.length > 0 ? { cookies } : {}),
        body,
        isBase64Encoded: binary
      };
    }

    const isMultiValueMode = Boolean(event.multiValueHeaders);
    if (isMultiValueMode) {
      for (const [k, v] of Object.entries(outHeaders)) {
        multiValueHeaders[k] = [v];
      }
    }
    if (cookies.length > 0) {
      multiValueHeaders['set-cookie'] = cookies;
      if (event.requestContext?.elb && !isMultiValueMode) {
        // This target group only reads `headers`, where each name can be used once. Names ignore case, so each cookie
        // gets its own spelling.
        cookies.forEach((cookie, i) => { outHeaders[cookieHeaderName(i)] = cookie; });
      }
    }
    const includeMultiValue = isMultiValueMode || cookies.length > 0;
    return {
      statusCode: res.status,
      headers: outHeaders,
      ...(includeMultiValue ? { multiValueHeaders } : {}),
      body,
      isBase64Encoded: binary
    };
  };
};

/** BareJS exported `handle`. */
export const handle = awsLambda;
