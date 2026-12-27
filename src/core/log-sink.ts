/** Calls the app's log function. A log that fails must not fail the request. */
export const callSink = <T>(sink: (entry: T) => void, entry: T): void => {
  try {
    const out: any = sink(entry);
    if (out && typeof out.catch === 'function') out.catch(() => {});
  } catch (err) {
    console.error('[BareJS] onLog failed:', err);
  }
};

/** The path of a request for the log. The query is left out, because it can hold a token, for example of a WebSocket. */
export const logPath = (url: string): string => {
  const start = url.indexOf('/', 8);
  if (start === -1) return '/';
  const query = url.indexOf('?', start);
  return query === -1 ? url.slice(start) : url.slice(start, query);
};

/** One entry as one line of JSON. Terminals also obey the control characters above 0x7f, which `JSON.stringify()` keeps. */
export const jsonLine = (entry: unknown): string =>
  JSON.stringify(entry).replace(/[\x7f-\x9f\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
