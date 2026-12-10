const NODE_ENV_KEY = 'NODE_ENV';
const DEBUG_UAF_KEY = 'BARE_DEBUG_UAF';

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

/** BareJS exported `isDebugUafEnv`. */
export const isDebugUafEnv = (): boolean => {
  const proc = (globalThis as any).process;
  const env = proc && proc.env;
  return env ? (env[NODE_ENV_KEY] === 'development' || env[DEBUG_UAF_KEY] === '1') : false;
};
