/** Types that a route gets from its schemas and its path, for `BareJS` and `BareEdge`. */

/** Type definition for `InferSchema`. */
export type InferSchema<S> =
  S extends { '~standard': { types?: { output: infer T } } } ? T
  : S extends { static: infer T } ? T
  : S extends { _output: infer T } ? T
  : any;

type SuccessStatusKey = 200 | 201 | 202 | 203 | 204 | '200' | '201' | '202' | '203' | '204';
type ErrorStatusKey =
  | 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 502 | 503
  | '400' | '401' | '403' | '404' | '409' | '413' | '415' | '422' | '429' | '500' | '502' | '503';

type IsSingleSchema<S> =
  S extends { '~standard': any } ? true
  : S extends { static: any } ? true
  : S extends { _output: any } ? true
  : S extends { type: string } ? true
  : S extends { properties: Record<string, any> } ? true
  : false;

/** Type definition for `InferResponseSuccess`. */
export type InferResponseSuccess<R> =
  IsSingleSchema<R> extends true
    ? InferSchema<R>
    : R extends Record<string | number, any>
      ? ([Extract<keyof R, SuccessStatusKey>] extends [never]
          ? InferSchema<R[keyof R]>
          : InferSchema<R[Extract<keyof R, SuccessStatusKey>]>)
      : InferSchema<R>;

/** Type definition for `InferResponseError`. */
export type InferResponseError<R> =
  IsSingleSchema<R> extends true
    ? any
    : R extends Record<string | number, any>
      ? ([Extract<keyof R, ErrorStatusKey>] extends [never]
          ? any
          : InferSchema<R[Extract<keyof R, ErrorStatusKey>]>)
      : any;

type CleanParam<S extends string> =
  S extends `${infer Name}{${string}` ? Name
  : S extends `${infer Name}?` ? Name
  : S;

/** `[Param, Rest]`, where a `/` in the pattern of `:id{[^/]+}` does not end the parameter. */
type SplitParam<Param extends string, Rest extends string> =
  Param extends `${string}{${string}`
    ? Param extends `${string}}` | `${string}}?` ? [Param, Rest]
      : Rest extends `${infer More}/${infer After}` ? SplitParam<`${Param}/${More}`, After>
      : [`${Param}/${Rest}`, never]
    : [Param, Rest];

/** Type definition for `ExtractRouteParams`. */
export type ExtractRouteParams<P extends string> =
  P extends `:${string}` ? ExtractRouteParams<`/${P}`>
  // Only at the start of a segment: `/things:archive` has no parameter
  : P extends `${string}/:${infer First}/${infer Tail}`
    ? SplitParam<First, Tail> extends [infer Param extends string, infer Rest extends string]
      ? (Param extends `${string}?`
          ? { [K in CleanParam<Param>]?: string }
          : { [K in CleanParam<Param>]: string }) & ([Rest] extends [never] ? {} : ExtractRouteParams<`/${Rest}`>)
      : never
    : P extends `${string}/:${infer Param}`
      ? (Param extends `${string}?`
          ? { [K in CleanParam<Param>]?: string }
          : { [K in CleanParam<Param>]: string })
      : Record<string, string>;

/** What a macro is, whatever `ctx` it gets. */
export type MacroShape<V> = {
  beforeHandle?: (ctx: any, value: V) => any;
  resolve?: (ctx: any, value: V) => any;
};

type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

/** The options that `app.macro()` adds to a route. */
export type MacroOptions<Macros> = {
  [K in keyof Macros]?: Macros[K] extends MacroShape<infer V> ? V | false : any;
};

/** The values that the macros in the options `S` of a route put on `ctx`. */
export type MacroResolved<Macros, S> = [keyof Macros & keyof S] extends [never]
  ? {}
  : UnionToIntersection<{
      [K in keyof Macros & keyof S]: S[K] extends false | undefined
        ? {}
        : Macros[K] extends { resolve: (...args: any[]) => infer R }
          ? Awaited<R>
          : {};
    }[keyof Macros & keyof S]>;
