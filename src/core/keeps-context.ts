/**
 * Finds handlers in which `ctx` can get away from the check of its members. `status()` and `setHeader()` return `ctx`
 * itself, so the check does not see `send()` in `ctx.status(201).send('ok')`, or what `helper(ctx.status(201))` does.
 */

/** The index after the `)` for the `(` at `start`, or -1 when that is not certain. */
function endOfCall(src: string, start: number): number {
  const open: string[] = [];
  for (let i = start; i < src.length; i++) {
    const c = src[i]!;
    const inTemplate = open.at(-1) === '`';
    if (inTemplate) {
      if (c === '\\') i++;
      else if (c === '`') open.pop();
      else if (c === '$' && src[i + 1] === '{') open.push(src[++i]!);
      continue;
    }
    // A comment, a regular expression or a division
    if (c === '/') return -1;
    if (c === '"' || c === "'") {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '(' || c === '[' || c === '{' || c === '`') open.push(c);
    else if (c === ')' || c === ']' || c === '}') {
      open.pop();
      if (open.length === 0) return i + 1;
    }
  }
  return -1;
}

/** Whether a new statement starts after `before`, so that nothing can take its value. */
function startsStatement(before: string): boolean {
  let text = before;
  // Lines with only a comment
  for (let m; (m = /\n[^\S\n]*\/\/[^\n]*\n\s*$/.exec(text));) text = text.slice(0, m.index + 1);
  if (/\/\/[^\n]*\n\s*$/.test(text)) return false;
  return /(?:^|[;{})\]]|[^\w$.]else\s|[\w$'"`][^\S\n]*\n)\s*$/.test(text) && !/(?:^|[^\w$.])(?:return|yield|await|typeof|void|case|of|in|extends)\s*$/.test(text);
}

const ENDS_STATEMENT_RE = /^\s*(?:[;}]|$)|^[^\S\n]*\n(?:[^\S\n]*\/\/[^\n]*\n)*\s*[\w$]/;
/** Before the first part of `a, b`, where nothing takes the value of `a`. In `f(a, b)` something does. */
const BEFORE_SEQUENCE_RE = /(?:(?:^|=>)\s*\(?|[;{}]|(?:^|[^\w$.])return\s+)\s*$/;
const SELF = new Set(['status', 'setHeader']);
const REQUEST_VALUES_RE = /^\s*\.\s*(?:headers|url|method)(?![\w$])/;

/** An escape such as `\u0063tx` in a name. Escapes of other characters are only of use in strings. */
const escapesName = (src: string): boolean => {
  for (const m of src.matchAll(/\\u(?:\{([\da-f]+)\}|([\da-f]{4}))/gi)) {
    if (/[\w$]/.test(String.fromCodePoint(Math.min(parseInt((m[1] ?? m[2])!, 16), 0x10ffff)))) return true;
  }
  return false;
};

/**
 * `false` when `ctx`, or `ctx.req` with its signal, can end up where `members` does not say what is used of it.
 * @param body The source of the handler after its parameters.
 * @param name The name of the `ctx` parameter.
 */
export function keepsContext(body: string, name: string, members: ReadonlySet<string>): boolean {
  if (escapesName(body)) return false;
  const uses = new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${name.replace(/\$/g, '\\$')}\\s*\\??\\.\\s*(req|status|setHeader)(?![\\w$])`, 'g');
  /** Where the next part of a sequence starts, as in `return ctx.status(404), ctx.json(x)`. */
  let nextPart = -1;
  for (const use of body.matchAll(uses)) {
    let end = use.index + use[0].length;
    if (use[1] === 'req') {
      // The request of the fast path has no signal that tells of a disconnect
      if (!REQUEST_VALUES_RE.test(body.slice(end))) return false;
      continue;
    }
    for (;;) {
      const paren = /^\s*\(/.exec(body.slice(end));
      if (!paren || (end = endOfCall(body, end + paren[0].length - 1)) === -1) return false;
      const rest = body.slice(end);
      const chained = /^\s*\.\s*([\w$]+)/.exec(rest);
      if (chained) {
        if (!members.has(chained[1]!)) return false;
        if (!SELF.has(chained[1]!)) break;
        end += chained[0].length;
        continue;
      }
      const before = body.slice(0, use.index);
      const comma = /^\s*,\s*/.exec(rest);
      if (comma && (use.index === nextPart || BEFORE_SEQUENCE_RE.test(before))) {
        nextPart = end + comma[0].length;
        break;
      }
      if (!startsStatement(before) || !ENDS_STATEMENT_RE.test(rest)) return false;
      break;
    }
  }
  return true;
}
