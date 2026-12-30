/**
 * Zero-dependency JSX/TSX server-side rendering and streaming `<Suspense>` runtime.
 *
 * @module
 */

import { escapeHtml, raw, type HtmlString } from './html';

export { escapeHtml, raw, type HtmlString };

/** Type definition for `JSXChild`. */
export type JSXChild =
  | JSXNode
  | Promise<JSXNode>
  | HtmlString
  | string
  | number
  | boolean
  | null
  | undefined
  | JSXChild[];

/** Type definition for `Component`. */
export type Component<P = any> = (props: P) => JSXChild | Promise<JSXChild>;

/** BareJS exported `JSX_BRAND`. */
export const JSX_BRAND = Symbol.for('barejs.jsx');

/** Configuration and type contract for `JSXNode`. */
export interface JSXNode {
  readonly [JSX_BRAND]: true;
  type: string | typeof Fragment | typeof Suspense | Component<any>;
  props: Record<string, any>;
}

/** BareJS exported `Fragment`. */
export const Fragment = (props: { children?: JSXChild }): JSXNode => ({
  [JSX_BRAND]: true,
  type: Fragment,
  props: props ?? {}
});

/** BareJS exported `Suspense`. */
export const Suspense = (props: { fallback?: JSXChild; children?: JSXChild }): JSXNode => ({
  [JSX_BRAND]: true,
  type: Suspense,
  props: props ?? {}
});

const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);

const BOOLEAN_ATTRS = new Set([
  'allowfullscreen', 'async', 'autofocus', 'autoplay', 'checked', 'controls',
  'default', 'defer', 'disabled', 'formnovalidate', 'hidden', 'inert', 'ismap',
  'loop', 'multiple', 'muted', 'nomodule', 'novalidate', 'open', 'playsinline',
  'readonly', 'required', 'reversed', 'selected'
]);

/** BareJS exported `jsx`. */
export const jsx = (
  type: JSXNode['type'],
  props: Record<string, any> | null
): JSXNode => ({
  [JSX_BRAND]: true,
  type,
  props: props ?? {}
});

/** BareJS exported `jsxs`. */
export const jsxs = jsx;
/** BareJS exported `jsxDEV`. */
export const jsxDEV = jsx;

const isJsxNode = (v: unknown): v is JSXNode =>
  typeof v === 'object' && v !== null && (v as any)[JSX_BRAND] === true;

const RAW_BRAND = Symbol.for('BareRawHtml');

const isHtmlString = (v: unknown): v is HtmlString =>
  typeof v === 'object' && v !== null && (v as any)[RAW_BRAND] === true;

/** `--name`, or a property such as `color` and `-webkit-mask`. */
const CSS_NAME_RE = /^(?:--[\w\u0080-\uffff-]+|-?[a-zA-Z][a-zA-Z-]*)$/;
/** `(`, then text without quotes and brackets, then `)`. This is one piece for `url(…)` and for every other function. */
const PLAIN_GROUP_RE = /\((?!\s*["'])(?:[^"'()[\]{}\\/\n\r\f]|\/(?!\*)|\\[^\n\r\f])*\)/y;
const STRING_RE = /"(?:[^"\\\n\r\f]|\\[^\n\r\f])*"|'(?:[^'\\\n\r\f]|\\[^\n\r\f])*'/y;
const QUOTE_NEXT_RE = /\(\s*["']/y;

const matchAt = (re: RegExp, text: string, at: number): string => {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? '';
};

/**
 * Whether a style value stays inside its own declaration. Without this check `red; position: fixed` from a user would add
 * a second declaration. Quotes and brackets must be closed, and a `;` may only stand inside them.
 */
const isOneCssValue = (value: string): boolean => {
  if (!/["'()[\]{};\\/]/.test(value)) return true;
  /** Open brackets. `unsure`: it may be `url(`, where quotes and brackets have no meaning and the first `)` is the end. */
  const open: Array<{ end: string; unsure: boolean }> = [];
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    const unsure = open[open.length - 1]?.unsure === true;
    if (c === '\\') {
      if (++i >= value.length || /[\n\r\f]/.test(value[i]!)) return false;
    } else if (c === '"' || c === "'") {
      const text = matchAt(STRING_RE, value, i);
      if (!text || (unsure && /[;)]/.test(text))) return false;
      i += text.length - 1;
    } else if (c === '(') {
      const plain = matchAt(PLAIN_GROUP_RE, value, i);
      if (plain && !(unsure && plain.includes(';'))) i += plain.length - 1;
      else open.push({ end: ')', unsure: unsure || !matchAt(QUOTE_NEXT_RE, value, i) });
    } else if (c === '[') open.push({ end: ']', unsure });
    else if (c === ')' || c === ']') {
      if (open.pop()?.end !== c) return false;
    } else if (c === '{' || c === '}' || (c === '/' && value[i + 1] === '*')) return false;
    else if (c === ';' && (unsure || open.length === 0)) return false;
  }
  return open.length === 0;
};

const styleToString = (style: Record<string, any>): string => {
  let out = '';
  for (const [k, v] of Object.entries(style)) {
    if (v === null || v === undefined || v === false || typeof v === 'function') continue;
    const prop = k.startsWith('--') ? k : k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
    const text = String(v);
    if (CSS_NAME_RE.test(prop) && isOneCssValue(text)) out += `${prop}:${text};`;
  }
  return out;
};

const SAFE_ATTR_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href', 'data']);
// Browsers skip leading control characters and spaces, and tabs and newlines anywhere in the scheme
const SCRIPT_URL_RE = /^[\u0000-\u0020]*j[\t\n\r]*a[\t\n\r]*v[\t\n\r]*a[\t\n\r]*s[\t\n\r]*c[\t\n\r]*r[\t\n\r]*i[\t\n\r]*p[\t\n\r]*t[\t\n\r]*:/i;

const renderAttrs = (props: Record<string, any>): string => {
  let out = '';
  let mergedClass = '';
  for (const [rawKey, val] of Object.entries(props)) {
    if (rawKey === 'children' || rawKey === 'key' || rawKey === 'dangerouslySetInnerHTML') continue;
    // The text of a function is its source code. The browser could not call `onClick={() => …}` of the server anyway.
    if (val === null || val === undefined || typeof val === 'function') continue;
    const key = rawKey === 'className' ? 'class' : rawKey === 'htmlFor' ? 'for' : rawKey;
    if (!SAFE_ATTR_NAME_RE.test(key)) continue;
    if (val === false) {
      if (BOOLEAN_ATTRS.has(key.toLowerCase())) continue;
      out += ` ${key}="false"`;
      continue;
    }
    if (key === 'class') {
      const cls = String(val).trim();
      if (cls) mergedClass = mergedClass ? `${mergedClass} ${cls}` : cls;
      continue;
    }
    if (key === 'style' && typeof val === 'object') {
      const css = styleToString(val);
      if (css) out += ` style="${escapeHtml(css)}"`;
      continue;
    }
    if (val === true) {
      out += BOOLEAN_ATTRS.has(key.toLowerCase()) ? ` ${key}` : ` ${key}="true"`;
      continue;
    }
    const text = String(val);
    if (URL_ATTRS.has(key.toLowerCase()) && SCRIPT_URL_RE.test(text)) continue;
    out += ` ${key}="${escapeHtml(text)}"`;
  }
  if (mergedClass) out = ` class="${escapeHtml(mergedClass)}"` + out;
  return out;
};

interface PendingSuspense {
  id: number;
  parentId?: number;
  promise: Promise<string>;
}

interface SuspenseState {
  pending: PendingSuspense[];
  nextId: number;
}

const renderListAsync = async (
  list: JSXChild[],
  index: number,
  out: string,
  current: Promise<string>,
  state?: SuspenseState,
  parentId?: number
): Promise<string> => {
  out += await current;
  for (let i = index + 1; i < list.length; i++) {
    const part = renderNodeInternal(list[i], state, parentId);
    out += typeof part === 'string' ? part : await part;
  }
  return out;
};

/** Returns a string when nothing in the tree is async, so plain markup costs no promises. */
const renderNodeInternal = (
  resolved: JSXChild | Promise<JSXChild>,
  state?: SuspenseState,
  parentId?: number
): string | Promise<string> => {
  if (resolved instanceof Promise) return resolved.then((node) => renderNodeInternal(node, state, parentId));
  if (resolved === null || resolved === undefined || typeof resolved === 'boolean' || typeof resolved === 'function') return '';
  if (typeof resolved === 'string') return escapeHtml(resolved);
  if (typeof resolved === 'number') return String(resolved);
  if (isHtmlString(resolved)) return resolved.value;
  if (Array.isArray(resolved)) {
    let out = '';
    for (let i = 0; i < resolved.length; i++) {
      const part = renderNodeInternal(resolved[i], state, parentId);
      if (typeof part !== 'string') return renderListAsync(resolved, i, out, part, state, parentId);
      out += part;
    }
    return out;
  }
  if (!isJsxNode(resolved)) return escapeHtml(String(resolved));

  const { type, props } = resolved;

  if (type === Fragment) {
    return renderNodeInternal(props.children, state, parentId);
  }

  if (type === Suspense) {
    if (state) {
      const id = state.nextId++;
      const finish = (fallbackHtml: string): string => {
        const childPromise = (async () => renderNodeInternal(props.children, state, id))();
        childPromise.catch(() => {});
        state.pending.push({ id, parentId, promise: childPromise });
        return `<template id="B:${id}"></template>${fallbackHtml}<!--/B:${id}-->`;
      };
      const fallback = renderNodeInternal(props.fallback ?? '', undefined);
      return typeof fallback === 'string' ? finish(fallback) : fallback.then(finish);
    }
    return renderNodeInternal(props.children, undefined);
  }

  if (typeof type === 'function') {
    const out = type(props);
    return renderNodeInternal(out, state, parentId);
  }

  const tag = String(type);
  if (!/^[a-zA-Z][a-zA-Z0-9-]*$/.test(tag)) {
    throw new Error(`[BareJS JSX] Invalid HTML tag name: "${tag}"`);
  }
  const attrs = renderAttrs(props);
  if (VOID_ELEMENTS.has(tag.toLowerCase())) {
    return `<${tag}${attrs}>`;
  }
  if (props.dangerouslySetInnerHTML && typeof props.dangerouslySetInnerHTML.__html === 'string') {
    return `<${tag}${attrs}>${props.dangerouslySetInnerHTML.__html}</${tag}>`;
  }
  const inner = renderNodeInternal(props.children, state, parentId);
  return typeof inner === 'string'
    ? `<${tag}${attrs}>${inner}</${tag}>`
    : inner.then((html) => `<${tag}${attrs}>${html}</${tag}>`);
};

/** Renders a JSX tree (including async components) to an HTML string. */
export const renderToString = async (node: JSXChild): Promise<string> => {
  return renderNodeInternal(node, undefined);
};

const SWAP_SCRIPT_FN =
  '<script>function $B(i,t){var a=document.getElementById("B:"+i),b=document.getElementById("S:"+i);if(!a||!b)return;var p=a.parentNode,n=a.nextSibling;while(n&&!(n.nodeType===8&&n.data==="/B:"+i)){var x=n.nextSibling;p.removeChild(n);n=x;}p.insertBefore(b.content,n);p.removeChild(a);if(n)p.removeChild(n);b.remove();}</script>';

/**
 * Streams a JSX tree as a Web `ReadableStream<Uint8Array>`, flushing `<Suspense fallback>`
 * immediately and streaming out-of-order `<template>` replacement chunks as async children resolve.
 */
export const renderToReadableStream = (node: JSXChild): ReadableStream<Uint8Array> => {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        const state: SuspenseState = { pending: [], nextId: 0 };
        const shell = await renderNodeInternal(node, state);
        controller.enqueue(encoder.encode(shell));

        if (state.pending.length > 0) {
          controller.enqueue(encoder.encode(SWAP_SCRIPT_FN));
          const flushed = new Set<number>();
          const ready = new Map<number, { parentId?: number; html: string }>();
          const flushReady = () => {
            let progressed = true;
            while (progressed) {
              progressed = false;
              for (const [id, entry] of ready) {
                if (entry.parentId === undefined || flushed.has(entry.parentId)) {
                  ready.delete(id);
                  flushed.add(id);
                  const chunk = `<template id="S:${id}">${entry.html}</template><script>$B(${id})</script>`;
                  controller.enqueue(encoder.encode(chunk));
                  progressed = true;
                }
              }
            }
          };
          let started = 0;
          // Boundaries found inside a finished one start at once, without waiting for its slower siblings
          const runPending = (): Promise<unknown> =>
            Promise.all(state.pending.slice(started, (started = state.pending.length)).map(async (item) => {
              const html = await item.promise;
              ready.set(item.id, { parentId: item.parentId, html });
              flushReady();
              await runPending();
            }));
          await runPending();
          flushReady();
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    }
  });
};

/** Convenience helper returning a `text/html; charset=utf-8` Response from a JSX tree. */
export const htmlResponse = async (
  node: JSXChild,
  status = 200,
  headers?: Record<string, string> | Headers
): Promise<Response> => {
  const h = new Headers(headers as any);
  if (!h.has('content-type')) h.set('content-type', 'text/html; charset=utf-8');
  return new Response(await renderToString(node), { status, headers: h });
};

const STREAMING_BRAND = Symbol.for('barejs.streaming');

/** Convenience helper returning a streaming `text/html; charset=utf-8` Response with `<Suspense>` support. */
export const streamResponse = (
  node: JSXChild,
  status = 200,
  headers?: Record<string, string> | Headers
): Response => {
  const h = new Headers(headers as any);
  if (!h.has('content-type')) h.set('content-type', 'text/html; charset=utf-8');
  const res = new Response(renderToReadableStream(node), { status, headers: h });
  (res as any)[STREAMING_BRAND] = true;
  return res;
};

/** BareJS public export. */
export namespace JSX {
  export type Element = JSXNode | Promise<JSXNode>;
  export type ElementType = string | ((props: any) => JSXChild | Promise<JSXChild>);
  export interface ElementChildrenAttribute {
    children: {};
  }
  export interface IntrinsicElements {
    [elemName: string]: Record<string, any>;
  }
}
