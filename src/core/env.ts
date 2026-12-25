const NODE_ENV_KEY = 'NODE_ENV';

/**
 * Runtime environment readers that prevent bundlers (e.g. `Bun.build()`)
 * from constant-folding `process.env.NODE_ENV` at build time.
 */
export const getNodeEnv = (): string | undefined => {
  const proc = (globalThis as any).process;
  const env = proc && proc.env;
  return env ? env[NODE_ENV_KEY] : undefined;
};

/** BareJS exported `isDevEnv`. */
export const isDevEnv = (): boolean => getNodeEnv() === 'development';

/** BareJS exported `isProdEnv`. */
export const isProdEnv = (): boolean => getNodeEnv() === 'production';
