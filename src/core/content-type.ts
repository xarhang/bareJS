const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** Whether `bytes` are valid UTF-8 text without NUL. */
export function isUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.indexOf(0) !== -1) return false;
  try {
    strictUtf8.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Restores the type of a rebuilt response. On Bun `new Response('text')` has no `content-type` in its
 * headers (Bun adds it when sending), so a response rebuilt from the bytes would lose it.
 */
export function keepTextType(headers: Headers, bytes: Uint8Array): void {
  if ((globalThis as any).Bun !== undefined && !headers.has('content-type') && isUtf8Text(bytes)) {
    headers.set('content-type', 'text/plain;charset=utf-8');
  }
}

/** A copy of `headers` with the type that `keepTextType()` restores. `start` may end inside a character. */
export function withTextType(headers: Headers, start: Uint8Array | undefined): Headers {
  const copy = new Headers(headers);
  if (start && (globalThis as any).Bun !== undefined && !copy.has('content-type') && start.indexOf(0) === -1) {
    let end = start.byteLength;
    while (end > 0 && end > start.byteLength - 4 && (start[end - 1]! & 0xc0) === 0x80) end--;
    if (end > 0 && start[end - 1]! >= 0xc0) end--;
    keepTextType(copy, start.subarray(0, end));
  }
  return copy;
}
