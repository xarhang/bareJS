const ON_BUN = typeof (globalThis as any).Bun !== 'undefined';

/**
 * The `ResponseInit` of a plain 200 reply, made once per content type. On Bun, `new Response()` copies a `Headers`
 * object faster than it reads a literal. The copy belongs to that one response, so a header or cookie set on it
 * never reaches another one. Never hand out or change the object itself.
 */
export const okInit = (contentType: string): ResponseInit => {
  const headers = { 'content-type': contentType };
  return { status: 200, headers: ON_BUN ? new Headers(headers) : headers };
};
