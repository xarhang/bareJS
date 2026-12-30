/**
 * XSS-safe HTML tagged template literals (`html`, `raw`, `escapeHtml`).
 *
 * @module
 */

/** BareJS exported `RAW_BRAND`. */
export const RAW_BRAND = Symbol.for('BareRawHtml');

/** Configuration and type contract for `HtmlString`. */
export interface HtmlString {
  readonly [RAW_BRAND]: true;
  readonly value: string;
  toString(): string;
  toResponse(status?: number, headers?: Record<string, string>): Response;
}

const ESC_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

const ESC_RE = /[&<>"']/g;

/** BareJS exported `escapeHtml`. */
export const escapeHtml = (input: string): string =>
  input.replace(ESC_RE, (ch) => ESC_MAP[ch]!);

const makeHtmlString = (value: string): HtmlString => ({
  [RAW_BRAND]: true,
  value,
  toString() {
    return value;
  },
  toResponse(status = 200, headers?: Record<string, string>): Response {
    const h = new Headers(headers);
    if (!h.has('content-type')) {
      h.set('content-type', 'text/html; charset=utf-8');
    }
    return new Response(value, { status, headers: h });
  }
});

/**
 * Marks a trusted HTML string so `html` tagged templates will not double-escape it.
 * Only pass sanitized or static trusted markup.
 */
export const raw = (trustedHtml: string): HtmlString => makeHtmlString(String(trustedHtml));

const renderPart = (part: unknown): string => {
  // A function would show its source code, which can hold what only the server should know
  if (part === null || part === undefined || part === false || typeof part === 'function') return '';
  if (typeof part === 'object' && (part as any)[RAW_BRAND] === true) {
    return (part as HtmlString).value;
  }
  if (Array.isArray(part)) {
    let out = '';
    for (let i = 0; i < part.length; i++) out += renderPart(part[i]);
    return out;
  }
  return escapeHtml(String(part));
};

/**
 * XSS-safe HTML tagged template literal (Edge-safe, zero dependencies).
 *
 * Example:
 *   `app.get('/hi', (ctx) => html\`<h1>Hello ${ctx.query.name}</h1>\`.toResponse())`
 *   `app.get('/hi', (ctx) => ctx.html(String(html\`<h1>Hello ${ctx.query.name}</h1>\`)))`
 */
export const html = (strings: TemplateStringsArray, ...values: unknown[]): HtmlString => {
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i++) {
    out += renderPart(values[i]) + (strings[i + 1] ?? '');
  }
  return makeHtmlString(out);
};
