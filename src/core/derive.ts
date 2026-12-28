/** What `derive()`, `macro()` and their values do, for `BareJS` and `BareEdge`. */
import type { MacroShape } from './route-types';

/** Closes a value that a `derive()` or macro returned after the reply. Not the server of Bun that `{ ...ctx }` copies: disposing it stops the app. */
const disposeLater = (ctx: any, val: any, key?: string): void => {
  if (val === ctx || key === '_peerSource') return;
  if (!val || typeof val !== 'object') return;
  for (const symbol of [(Symbol as any).asyncDispose, (Symbol as any).dispose]) {
    if (symbol && typeof val[symbol] === 'function') {
      ctx.defer(() => val[symbol]());
      return;
    }
  }
};

/** Middleware that puts what `resolve` returns on `ctx`, except the names that `isReserved` keeps for `ctx` itself. */
export const deriveMiddleware = (resolve: (ctx: any) => any, isReserved: (key: string) => boolean): any =>
  Object.assign(
    async (ctx: any, next: any) => {
      const values = await resolve(ctx);
      if (values && typeof values === 'object') {
        disposeLater(ctx, values);
        for (const key of Object.keys(values)) {
          const val = values[key];
          if (key === 'user') ctx.set('user', val);
          else if (!isReserved(key)) ctx[key] = val;
          disposeLater(ctx, val, key);
        }
      }
      return next();
    },
    { __isDerive: true }
  );

/** Copies the macros of `defs` to `macros`. */
export const addMacros = (macros: Record<string, any>, defs: Record<string, any>): void => {
  for (const [name, def] of Object.entries(defs)) {
    if (name === '__proto__' || name === 'constructor' || name === 'prototype') continue;
    if (def && typeof def === 'object') macros[name] = def;
  }
};

/** The middleware of the macros that the options of a route turn on. */
export const macroMiddleware = (
  macros: Record<string, MacroShape<any>>,
  options: Record<string, any>,
  isReserved: (key: string) => boolean
): any[] => {
  const out: any[] = [];
  for (const name of Object.keys(macros)) {
    if (!Object.hasOwn(options, name)) continue;
    const value = options[name];
    if (value === undefined || value === false) continue;
    const { beforeHandle, resolve } = macros[name]!;
    if (beforeHandle) {
      out.push((ctx: any, next: any) => {
        const early = beforeHandle(ctx, value);
        if (early && typeof early.then === 'function') return early.then((res: any) => (res !== undefined ? res : next()));
        return early !== undefined ? early : next();
      });
    }
    if (resolve) out.push(deriveMiddleware((ctx) => resolve(ctx, value), isReserved));
  }
  return out;
};
