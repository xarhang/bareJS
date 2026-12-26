/**
 * The second half of `llms.txt`: every option and every error code, made from `docs/reference.md` and `docs/errors.md`
 * by `bun run docs:sync`. `verify-docs-coverage.ts` checks that those two files leave nothing out.
 *
 * The rules and the table of common mistakes in `llms.txt` are copied to `skills/barejs/SKILL.md`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SITE = 'https://xarhang.github.io/bareJS/docs/';

/** Replaces the text between `<!-- <name>:start … -->` and `<!-- <name>:end -->`. */
const fill = (text: string, name: string, content: string, file: string): string => {
  const block = new RegExp(`(<!-- ${name}:start[^>]*-->\\n)[\\s\\S]*?(<!-- ${name}:end -->)`);
  if (!block.test(text)) throw new Error(`${file} has no <!-- ${name}:start --> … <!-- ${name}:end -->`);
  return text.replace(block, (_, start: string, end: string) => `${start}${content.trim()}\n${end}`);
};

const cells = (row: string): string[] =>
  row.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll('\\|', '|'));

/** One line per row: shorter than a table, and the names of the columns are not far away. */
const tableToList = (rows: string[]): string[] => {
  const [head, , ...body] = rows.map(cells) as [string[], string[], ...string[][]];
  const hasDefault = head.indexOf('Default');
  return body.map((row) => {
    const text = row[row.length - 1]!;
    const facts = row.slice(1, -1).map((cell, i) => (i + 1 === hasDefault && cell !== '—' ? `default ${cell}` : cell)).filter((cell) => cell !== '—');
    return `- ${row[0]}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}: ${text}`;
  });
};

const reference = (root: string): string => {
  const lines = readFileSync(join(root, 'docs/reference.md'), 'utf8')
    .replace(/ \(<!-- AUTO:\w+ -->.*?<!-- \/AUTO:\w+ -->\)/g, '')
    .replace(/<!-- AUTO:\w+ -->(.*?)<!-- \/AUTO:\w+ -->/g, '$1')
    .replace(/ ?\[(Options[^\]]*)\]\(#[^)]*\)\.?/g, '')
    .replace(/\[([^\]]+)\]\(#[^)]*\)/g, '$1')
    .replace(/\]\((?=[a-z-]+\.md)/g, `](${SITE}`)
    .split('\n')
    .slice(1);

  const out: string[] = [];
  let code = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('```')) code = !code;
    if (code || line.startsWith('```')) out.push(line);
    else if (line.startsWith('|')) {
      const rows: string[] = [];
      while (lines[i]?.startsWith('|')) rows.push(lines[i++]!);
      i--;
      if (out.at(-1) === '') out.pop();
      out.push(...tableToList(rows));
    } else if (line !== '---') out.push(line.replace(/^(#+) (?:\d+\. )?/, '#$1 '));
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
};

const errorCodes = (root: string): string => {
  const text = readFileSync(join(root, 'docs/errors.md'), 'utf8');
  const codes = [...text.matchAll(/^### `([A-Z_]+)`\n([\s\S]*?)(?=^##|$(?![\s\S]))/gm)].map(([, code, body]) => {
    const status = body!.match(/^\*\*(?:Status|Sent as):\*\* (.+)$/m)?.[1];
    const fix = body!.match(/^\*\*What to do:\*\* (.+)$/m)?.[1];
    if (!status || !fix) throw new Error(`docs/errors.md: ${code} needs a **Status:** (or **Sent as:**) and a **What to do:** line`);
    const [, where, cause] = status.match(/^(.+?)\. (.+)$/) ?? [];
    return `- \`${code}\` (${where}): ${cause} **Fix:** ${fix}`;
  });
  return codes.join('\n').replace(/\[([^\]]+)\]\(#[^)]*\)/g, '$1').replace(/\]\((?=[a-z-]+\.md)/g, `](${SITE}`);
};

/** The new text of `llms.txt` and of the skill. */
export const syncLlms = (root: string): Record<string, string> => {
  let llms = readFileSync(join(root, 'llms.txt'), 'utf8');
  llms = fill(llms, 'reference', reference(root), 'llms.txt');
  llms = fill(llms, 'errors', errorCodes(root), 'llms.txt');

  const skill = 'skills/barejs/SKILL.md';
  let skillText = readFileSync(join(root, skill), 'utf8');
  for (const name of ['rules', 'mistakes']) {
    const part = llms.match(new RegExp(`<!-- ${name}:start[^>]*-->\\n([\\s\\S]*?)<!-- ${name}:end -->`))?.[1];
    if (!part) throw new Error(`llms.txt has no <!-- ${name}:start --> … <!-- ${name}:end -->`);
    skillText = fill(skillText, name, part, skill);
  }
  return { 'llms.txt': llms, [skill]: skillText };
};
