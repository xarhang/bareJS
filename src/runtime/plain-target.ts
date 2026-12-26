/** What the engines of Node.js check before a request may stay a `LazyRequest`. */
import { isValidHostHeader } from '../core/proxy-ip';

/** Paths that a `Request` keeps as they are. Others, such as `/a/../b`, `//a` or `/%2e`, need its URL parser. */
export const PLAIN_TARGET_RE = /^(?:\/(?!\/|\.|%2)[\w\-.~!$&()*+,;=:@%]*)+(?:\?[\w\-.~!$&()*+,;=:@%/?]*)?$/;
/**
 * Whether a url parser reads this value of a path parameter as another path. It drops the segments `.` and `..`, also as
 * `%2e`, and turns `\` into `/`. The routes that a server matches itself get the path as it was sent.
 */
export const isOtherPath = (param: string | undefined): boolean => param === '.' || param === '..' || (param !== undefined && param.includes('\\'));
/** Whether a method can have a body. `HEAD` and the rest need a real `Request`. */
export const LAZY_METHODS: Record<string, boolean | undefined> = Object.assign(Object.create(null), { GET: false, POST: true, PUT: true, PATCH: true, DELETE: true });

/** The last valid `Host`, and the origin that it gives. */
let knownHost = '';
let knownOrigin = '';

/** The part of a url before the path, as a `Request` would write it. `undefined` when the host is not valid. */
export function originOf(host: string): string | undefined {
  if (host === knownHost) return knownOrigin;
  if (!isValidHostHeader(host)) return undefined;
  let href: string;
  try {
    href = new URL(`http://${host}/`).href;
  } catch {
    return undefined;
  }
  // `Host: a:443` is a plain `https://a` with TLS and not without, so only hosts that stay the same are kept
  if (href !== `http://${host}/` || host.includes(':443')) return undefined;
  knownHost = host;
  knownOrigin = `://${host}`;
  return knownOrigin;
}
