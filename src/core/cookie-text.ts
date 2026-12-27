/**
 * Shared checks for cookie text. Used by the server, `barejs/edge` and `idempotency()`, which must read one header alike.
 */

const isSpace = (code: number): boolean => code === 32 || code === 9;

/**
 * Removes spaces and tabs around the text, and nothing else. `trim()` also removes a no-break space, which is part of the
 * name for a browser: a sibling domain could set `\u00a0__Host-sid`, and it would be read as `__Host-sid`.
 */
export const trimSpace = (text: string): string => {
  let start = 0;
  let end = text.length;
  while (start < end && isSpace(text.charCodeAt(start))) start++;
  while (end > start && isSpace(text.charCodeAt(end - 1))) end--;
  return start === 0 && end === text.length ? text : text.slice(start, end);
};

/** Everything that may not be in a cookie name: `;`, `=`, spaces, control characters and what is not ASCII. */
export const NOT_IN_COOKIE_NAME = /[^\x21-\x3a\x3c\x3e-\x7e]/;
/** The same for the `Path` attribute, which may hold `=` and spaces. Other languages have to be percent-encoded. */
export const NOT_IN_COOKIE_PATH = /[^\x20-\x3a\x3c-\x7e]/;
/** A `Domain` has no space or comma either: where several cookies share one header line, a comma would start another one. */
export const NOT_IN_COOKIE_DOMAIN = /[^\x21-\x2b\x2d-\x3a\x3c-\x7e]/;
