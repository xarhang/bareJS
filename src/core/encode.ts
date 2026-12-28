/**
 * `encodeURIComponent()` throws on half a surrogate pair, which a JSON body can hold (`"\ud83d"`), so a client could
 * cause a 500. Zero `node:*` imports.
 */

/** For text: half a pair becomes U+FFFD, as in `new URL()`. */
export const encodeText = (text: string): string => {
  try {
    return encodeURIComponent(text);
  } catch {
    // With the `u` flag this matches only halves without their partner
    return encodeURIComponent(text.replace(/\p{Surrogate}/gu, '\ufffd'));
  }
};

/** For a `Location` header: other letters than those of ASCII make `Headers` throw, or reach the browser as something else. */
export const encodeLocation = (url: string): string =>
  /[^\x21-\x7e]/.test(url) ? url.replace(/[^\x21-\x7e]+/g, encodeText) : url;

/** For keys: two texts never give the same result, so one caller cannot reach the entry of another. */
export const encodeKey = (text: string): string => {
  try {
    return encodeURIComponent(text);
  } catch {
    // `encodeURIComponent()` never writes `%u`
    return Array.from(text, (c) => (/\p{Surrogate}/u.test(c) ? `%u${c.charCodeAt(0).toString(16)}` : encodeURIComponent(c))).join('');
  }
};
