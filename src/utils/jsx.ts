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

const styleToString = (style: Record<string, any>): string => {
  let out = '';
  for (const [k, v] of Object.entries(style)) {
    if (v === null || v === undefined || v === false) continue;
    const prop = k.startsWith('--') ? k : k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
    out += `${prop}:${String(v)};`;
  }
  return out;
};

const SAFE_ATTR_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;

const renderAttrs = (props: Record<string, any>): string => {
  let out = '';
  let mergedClass = '';
  for (const [rawKey, val] of Object.entries(props)) {
    if (rawKey === 'children' || rawKey === 'key' || rawKey === 'dangerouslySetInnerHTML') continue;
    if (val === null || val === undefined) continue;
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
    out += ` ${key}="${escapeHtml(String(val))}"`;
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

const renderNodeInternal = async (
  node: JSXChild | Promise<JSXChild>,
  state?: SuspenseState,
  parentId?: number
): Promise<string> => {
  const resolved = node instanceof Promise ? await node : node;
  if (resolved === null || resolved === undefined || typeof resolved === 'boolean') return '';
  if (typeof resolved === 'string') return escapeHtml(resolved);
  if (typeof resolved === 'number') return String(resolved);
  if (isHtmlString(resolved)) return resolved.value;
  if (Array.isArray(resolved)) {
    let out = '';
    for (let i = 0; i < resolved.length; i++) {
      out += await renderNodeInternal(resolved[i], state, parentId);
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
      const fallbackHtml = await renderNodeInternal(props.fallback ?? '', undefined);
      const childPromise = renderNodeInternal(props.children, state, id);
      childPromise.catch(() => {});
      state.pending.push({ id, parentId, promise: childPromise });
      return `<template id="B:${id}"></template>${fallbackHtml}<!--/B:${id}-->`;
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
  const inner = await renderNodeInternal(props.children, state, parentId);
  return `<${tag}${attrs}>${inner}</${tag}>`;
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
          const started = new Set<number>();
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
          while (flushed.size < state.pending.length) {
            const batch = state.pending.filter((p) => !started.has(p.id));
            if (batch.length === 0) break;
            await Promise.all(
              batch.map(async (item) => {
                started.add(item.id);
                const html = await item.promise;
                ready.set(item.id, { parentId: item.parentId, html });
                flushReady();
              })
            );
          }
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
