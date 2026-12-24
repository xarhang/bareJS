const isUnsafeKey = (k: string): boolean => k === '__proto__' || k === 'constructor' || k === 'prototype';

/**
 * `JSON.parse` that drops keys usable for prototype pollution. The result is only walked when the text
 * could contain such a key, because a `JSON.parse` reviver slows down every body.
 */
export const parseSafeJson = (text: string): any => {
  const parsed = JSON.parse(text);
  if (!/__proto__|constructor|prototype|\\u/.test(text)) return parsed;
  const stack: any[] = [parsed];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    for (const k of Object.keys(cur)) {
      if (!Array.isArray(cur) && isUnsafeKey(k)) delete cur[k];
      else stack.push(cur[k]);
    }
  }
  return parsed;
};
