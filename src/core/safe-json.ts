/** Whether a parsed `id` is one that JSON-RPC 2.0 allows: a string, a number, `null`, or left out (a notification). */
export const isRpcId = (id: unknown): boolean =>
  id === undefined || id === null || typeof id === 'string' || typeof id === 'number';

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
    // Only nested objects go on the stack: a body can hold a million numbers
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) {
        if (typeof cur[i] === 'object') stack.push(cur[i]);
      }
      continue;
    }
    for (const k of Object.keys(cur)) {
      if (isUnsafeKey(k)) delete cur[k];
      else if (typeof cur[k] === 'object') stack.push(cur[k]);
    }
  }
  return parsed;
};
