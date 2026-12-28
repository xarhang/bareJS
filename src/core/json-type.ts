/** @internal Whether a `Content-Type` header is JSON: `application/json`, or any type that ends in `+json`. */
export const isJsonType = (contentType: string | null | undefined): boolean => {
  if (!contentType) return false;
  if (contentType === "application/json") return true;
  const semi = contentType.indexOf(';');
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase();
  if (mime === "application/json") return true;
  if (!mime.endsWith("+json")) return false;
  const slash = mime.indexOf('/');
  return slash > 0 && slash < mime.length - 6;
};
