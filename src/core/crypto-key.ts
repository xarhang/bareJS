/** The global `CryptoKey` type is missing with `@types/node` 20 and no DOM types. */
export type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
