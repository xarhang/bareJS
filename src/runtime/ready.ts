/**
 * The `ready` promise of a server. When the server has not started by the time `start` returns, `await app.listen()` waits
 * for it too, and rejects when the port is in use, as on Bun. A caller that uses the server at once is not affected.
 */
export const readyOf = (raw: any, start: (resolve: () => void, reject: (e: unknown) => void) => void): Promise<void> => {
  let started = false;
  const ready = new Promise<void>((resolve, reject) => start(() => {
    started = true;
    delete raw.then; // Before `ready` resolves, or awaiting `raw` would never end
    resolve();
  }, reject));
  if (!started) {
    Object.defineProperty(raw, 'then', {
      configurable: true,
      value: (ok: any, fail: any) => ready.then(() => raw).then(ok, fail)
    });
  }
  return ready;
};
