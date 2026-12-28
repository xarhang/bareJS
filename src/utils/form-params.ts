/**
 * The same as `new URLSearchParams(text)`, but `a&b` is written as `a=&b=` first, because Node.js 24.21 to 24.24 and
 * 26.10 to 26.15.0 are slow at many names without a value (nodejs/node#67652).
 */
export const formParams = (text: string): URLSearchParams =>
  new URLSearchParams(text.replace(/(^(?:\?|(?!\?))|&)([^&=]+)(?=&|$)/g, '$1$2='));

/** Every value of `key` in the query of `url`. */
export const queryValues = (url: string | undefined, key: string): string[] => {
  const qIdx = url ? url.indexOf('?') : -1;
  if (qIdx === -1) return [];
  const hashIdx = url!.indexOf('#', qIdx);
  // With its `?`, because `URLSearchParams` drops the first one and a name can start with another
  const search = hashIdx === -1 ? url!.slice(qIdx) : url!.slice(qIdx, hashIdx);
  const out: string[] = [];
  for (const [k, v] of formParams(search)) if (k === key) out.push(v);
  return out;
};

const { versions } = (globalThis as any).process ?? {};
const ON_NODE = versions?.node !== undefined && versions.bun === undefined && versions.deno === undefined;

/**
 * Lets `formData()` of a request or response read a form with `formParams()`, also after `clone()`. Only on Node.js:
 * other runtimes read it themselves, and faster.
 */
export const readsForm = <T extends Request | Response>(source: T): T => {
  if (!ON_NODE || !Object.isExtensible(source) || Object.hasOwn(source, 'formData')) return source;
  const type = source.headers.get('content-type');
  if (!type || !/x-www-form-urlencoded/i.test(type)) return source;
  const parse = (body: ConstructorParameters<typeof Response>[0]) => new Response(body, { headers: { 'content-type': type } }).formData();
  const formData = async () => {
    const bytes = await source.arrayBuffer();
    // Node.js decides if this is a form. The type can also be a list, or name a form only in a parameter.
    const form = await parse('').catch(() => undefined);
    if (!form) return parse(bytes);
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    for (const [name, value] of formParams(text)) form.append(name, value);
    return form;
  };
  const clone = source.clone as () => T;
  Object.defineProperties(source, {
    formData: { configurable: true, writable: true, value: formData },
    clone: { configurable: true, writable: true, value: () => readsForm(clone.call(source)) }
  });
  return source;
};

/** For `app.fetch()`, which also gets requests that the app or another server has made. */
export const readsFormOf = (req: Request): void => {
  if (ON_NODE && req instanceof Request && req.method !== 'GET' && req.method !== 'HEAD') readsForm(req);
};
