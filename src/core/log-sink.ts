/** Calls the app's log function. A log that fails must not fail the request. */
export const callSink = <T>(sink: (entry: T) => void, entry: T): void => {
  try {
    const out: any = sink(entry);
    if (out && typeof out.catch === 'function') out.catch(() => {});
  } catch (err) {
    console.error('[BareJS] onLog failed:', err);
  }
};
