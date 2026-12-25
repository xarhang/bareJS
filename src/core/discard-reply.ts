const ignore = () => {};

/** Ends the source of a reply that nobody will read: a `Response`, a stream, or a generator. */
export const discardReply = (reply: any): void => {
  if (reply === null || typeof reply !== 'object') return;
  try {
    const source = reply instanceof Response ? reply.body : reply;
    if (source instanceof ReadableStream) {
      if (!source.locked) source.cancel().catch(ignore);
    } else if (typeof source?.[Symbol.asyncIterator] === 'function' && typeof source.return === 'function') {
      Promise.resolve(source.return()).catch(ignore);
    }
  } catch {
    // A source that fails while it ends is not a problem of the client
  }
};
