/**
 * Handler results that are already a body: bytes, `Blob` / `File`, and `ReadableStream`.
 */
export type RawBody = ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array>;

/** True when `v` must be sent as is instead of being serialized to JSON. */
export const isRawBody = (v: unknown): v is RawBody =>
  ArrayBuffer.isView(v) || v instanceof ArrayBuffer || v instanceof Blob || v instanceof ReadableStream;

/** Wraps a raw body in a `Response`. A content type set on the context wins over the default one. */
export const rawBodyResponse = (body: RawBody, status = 200, headers?: Record<string, string>): Response => {
  const isNullBody = status === 204 || status === 205 || status === 304;
  const contentType =
    headers?.['content-type'] || (body instanceof Blob && body.type) || 'application/octet-stream';
  const res = new Response(isNullBody ? null : (body as any), {
    status,
    headers: isNullBody ? {} : { 'content-type': contentType }
  });
  if (body instanceof ReadableStream) (res as any)[Symbol.for('barejs.streaming')] = true;
  return res;
};

const genEncoder = new TextEncoder();
/** Streams the values of a generator that a handler returned: text and bytes as they are, anything else as lines of JSON. */
export const generatorToResponse = (gen: any, status: number, hdrs?: Record<string, string>): Response => {
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const step = await gen.next();
          if (step.done) {
            controller.close();
            return;
          }
          const val = step.value;
          if (val === undefined || val === null) continue;
          if (val instanceof Uint8Array) {
            controller.enqueue(val);
          } else if (typeof val === 'string') {
            controller.enqueue(genEncoder.encode(val));
          } else {
            controller.enqueue(genEncoder.encode(JSON.stringify(val) + '\n'));
          }
          return;
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      try { gen.return?.(); } catch {}
    }
  });
  const outHeaders: Record<string, string> = hdrs ? { ...hdrs } : {};
  if (!outHeaders['content-type'] && !outHeaders['Content-Type']) {
    outHeaders['content-type'] = 'text/plain; charset=utf-8';
  }
  const streamRes = new Response(stream, { status, headers: outHeaders });
  (streamRes as any)[Symbol.for('barejs.streaming')] = true;
  (streamRes as any)[Symbol.for('barejs.generator')] = true;
  return streamRes;
};

const ON_BUN = typeof (globalThis as any).Bun !== 'undefined';
/** Set on a response the first time headers are added to it: the request it answered, and its headers before that. */
const FIRST_USE = Symbol.for('barejs.firstUse');

/**
 * Copies an empty response before headers are added to it. Apps can keep one `new Response(null, { status: 401 })` in a
 * constant and return it for every request; adding `Set-Cookie` to that object would send it to the next client.
 */
export const unshareResponse = (res: Response, req: unknown): Response => {
  const { status } = res;
  // On Workers this carries the socket of one client, which a copy would lose
  if (status === 101) return res;
  let headers: Headers | undefined = res.headers;
  if (status !== 204 && status !== 205 && status !== 304) {
    if (headers.has('content-type')) return res;
    if (ON_BUN) {
      // Reading `res.body` drops the implicit text type on Bun, so look for a second request instead: only an empty
      // response can be sent twice
      const first = (res as any)[FIRST_USE];
      if (!first) (res as any)[FIRST_USE] = { req, headers: (headers as any).count === 0 ? undefined : new Headers(headers) };
      if (!first || first.req === req) return res;
      headers = first.headers;
    } else if (res.body !== null) {
      return res;
    }
  }
  return new Response(null, { status, statusText: res.statusText, headers });
};
