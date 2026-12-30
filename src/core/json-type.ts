/** `type/subtype+json` of RFC 9110. `text/plain, application/x+json` is no type, and other servers do not read it as JSON. */
const JSON_SUFFIX_RE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+\+json$/;

/** @internal Whether a `Content-Type` header is JSON: `application/json`, or any type that ends in `+json`. */
export const isJsonType = (contentType: string | null | undefined): boolean => {
  if (!contentType) return false;
  if (contentType === "application/json") return true;
  const semi = contentType.indexOf(';');
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  return mime === "application/json" || (mime.endsWith("+json") && JSON_SUFFIX_RE.test(mime));
};
