/** Makes `await raw` wait for `until`. The `then` goes away before that, or awaiting `raw` would never end. */
const hold = (raw: any, until: Promise<unknown>): (() => void) => {
  const then = (ok: any, fail: any) => until.then(() => {
    release();
    return raw;
  }).then(ok, fail);
  const release = () => {
    if (Object.getOwnPropertyDescriptor(raw, 'then')?.value === then) delete raw.then;
  };
  Object.defineProperty(raw, 'then', { configurable: true, value: then });
  return release;
};

/**
 * The `ready` promise of a server. When the server has not started by the time `start` returns, `await app.listen()` waits
 * for it too, and rejects when the port is in use, as on Bun. A caller that uses the server at once is not affected.
 */
export const readyOf = (raw: any, start: (resolve: () => void, reject: (e: unknown) => void) => void): Promise<void> => {
  let started = false;
  let release: (() => void) | undefined;
  const ready = new Promise<void>((resolve, reject) => start(() => {
    started = true;
    release?.();
    resolve();
  }, reject));
  if (!started) release = hold(raw, ready);
  return ready;
};

/** `await app.listen()` waits for `others` too, the servers next to `raw`, and rejects when one of them cannot start. */
export const readyWith = (raw: any, others: Array<Promise<void>>): void => {
  const ready = Promise.all([raw.ready, ...others]).then(() => {});
  if (raw.ready) raw.ready = ready;
  // Not handled here: when nobody waits for it, a failure ends the process, as with the port of the app
  hold(raw, ready);
};
