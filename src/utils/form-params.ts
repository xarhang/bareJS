/**
 * The same as `new URLSearchParams(text)`, but `a&b` is written as `a=&b=` first, because some versions of Node.js are
 * slow at many names without a value.
 */
export const formParams = (text: string): URLSearchParams =>
  new URLSearchParams(text.replace(/(^(?:\?|(?!\?))|&)([^&=]+)(?=&|$)/g, '$1$2='));
