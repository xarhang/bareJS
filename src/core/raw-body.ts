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
