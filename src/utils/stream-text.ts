/** Longest line, event or body, in characters, that is kept in memory while a remote reply is parsed. */
export const MAX_REPLY_CHARS = 16 * 1024 * 1024;

const tooLarge = (max: number): Error => new Error(`Reply is larger than ${max} characters`);

/**
 * Splits text chunks into lines. Only the new chunk is searched, so a long line that arrives in many
 * small chunks takes time in proportion to its size. Throws when an unfinished line passes `max`.
 */
export const lineSplitter = (max = MAX_REPLY_CHARS): { push(text: string): string[]; rest(): string } => {
  let parts: string[] = [];
  let size = 0;
  const rest = (): string => {
    const line = parts.join('');
    parts = [];
    size = 0;
    return line;
  };
  return {
    push(text) {
      const lines: string[] = [];
      let start = 0;
      let nl: number;
      while ((nl = text.indexOf('\n', start)) !== -1) {
        const end = text.slice(start, nl);
        lines.push(parts.length > 0 ? rest() + end : end);
        start = nl + 1;
      }
      if (start < text.length) {
        size += text.length - start;
        if (size > max) throw tooLarge(max);
        parts.push(text.slice(start));
      }
      return lines;
    },
    rest
  };
};

/** Reads a body as text. Past `max` characters it stops the download and throws, or cuts the text when `cut` is set. */
export const readText = async (res: Response, max = MAX_REPLY_CHARS, cut = false): Promise<string> => {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true });
      parts.push(text);
      size += text.length;
      if (size > max) {
        if (!cut) throw tooLarge(max);
        return parts.join('').slice(0, max);
      }
      if (done) return parts.join('');
    }
  } finally {
    reader.cancel().catch(() => {});
  }
};
