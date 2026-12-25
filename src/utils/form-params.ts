/**
 * The same as `new URLSearchParams(text)`, but `a&b` is written as `a=&b=` first, because Node.js 24.21 to 24.24 and
 * 26.10 to 26.15.0 are slow at many names without a value (nodejs/node#67652).
 */
export const formParams = (text: string): URLSearchParams =>
  new URLSearchParams(text.replace(/(^(?:\?|(?!\?))|&)([^&=]+)(?=&|$)/g, '$1$2='));
