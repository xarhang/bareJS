/**
 * Checks shared by the Node and Edge `idempotency()` middlewares. Zero `node:*` imports.
 */
import type { CachedIdempotentEntry } from './store';

/** What a stored response was produced for; compared before it is replayed. */
export interface IdempotencyTags {
  /** Hash of the request cookies when they are not part of the key scope (`''` when there are none). */
  cookieTag?: string;
  /** Hash of the request body (`undefined` when it cannot be compared). */
  bodyHash?: string;
}

/** Picks the named cookies out of a raw `Cookie` header, in a stable order. */
export const pickScopeCookies = (header: string, names: string[]): string => {
  const found = new Map<string, string>();
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (names.includes(name) && !found.has(name)) found.set(name, part.slice(eq + 1).trim());
  }
  return names.filter((n) => found.has(n)).map((n) => `${n}=${found.get(n)}`).join(';');
};

/** Multipart retries use a fresh random boundary, so their bytes never match. */
export const hasComparableBody = (req: Request): boolean =>
  !(req.headers.get('content-type') || '').toLowerCase().startsWith('multipart/');

/**
 * Refuses to replay a stored response to a different request.
 * Never falls through to a second execution, because the first one already ran.
 */
export const idempotencyMismatch = (existing: CachedIdempotentEntry, tags: IdempotencyTags): Response | undefined => {
  if ((existing.cookieTag ?? '') !== (tags.cookieTag ?? '')) {
    return Response.json(
      {
        status: 'error',
        code: 'IDEMPOTENCY_SCOPE_MISMATCH',
        message: 'This Idempotency-Key was already used with different cookies. Set scopeCookies or keyScope to identify the caller.'
      },
      { status: 409 }
    );
  }
  if (existing.bodyHash !== undefined && tags.bodyHash !== undefined && existing.bodyHash !== tags.bodyHash) {
    return Response.json(
      { status: 'error', code: 'IDEMPOTENCY_KEY_REUSED', message: 'This Idempotency-Key was already used with a different request body' },
      { status: 422 }
    );
  }
  return undefined;
};
