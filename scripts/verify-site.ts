/**
 * Renders every page of the documentation website with its own `docs/docs-render.js` and checks the result
 * (part of `bun run test:docs`): tables have whole rows, no Markdown or comment is left as text, and every
 * link leads to a heading, a file of this repository or another website.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Renderer {
  DOCS: Record<string, { file: string }>;
  renderMarkdown(md: string, docKey: string): { html: string };
}

const loadRenderer = (root: string): Renderer => {
  const page = readFileSync(join(root, 'docs/docs.html'), 'utf8');
  const docs = /const DOCS = \{[\s\S]*?\n    \};/.exec(page);
  if (!docs) throw new Error('docs/docs.html: `const DOCS` not found');
  const script = readFileSync(join(root, 'docs/docs-render.js'), 'utf8');
  return new Function(`${docs[0]}\n${script}\nreturn { DOCS, renderMarkdown };`)();
};

export function verifySite(root = process.cwd()): string[] {
  const errors: string[] = [];
  const { DOCS, renderMarkdown } = loadRenderer(root);

  const pages = Object.entries(DOCS).map(([key, { file }]) => {
    // On the website, llms.txt and the docs/ folder are next to docs.html, as in this repository
    const { html } = renderMarkdown(readFileSync(join(root, file), 'utf8'), key);
    const anchors = new Set([...html.matchAll(/<(?:h\d|a) id="([^"]*)" data-anchor="([^"]*)"/g)].flatMap((m) => [m[1]!, m[2]!]));
    return { key, file, html, anchors };
  });
  const byKey = new Map(pages.map((p) => [p.key, p]));

  for (const { file, html } of pages) {
    for (const table of html.match(/<table>.*?<\/table>/gs) ?? []) {
      const columns = table.split('<th>').length - 1;
      for (const row of table.match(/<tr><td>.*?<\/tr>/gs) ?? []) {
        const cells = row.split('<td>').length - 1;
        if (cells !== columns) errors.push(`${file}: a table row has ${cells} cells instead of ${columns}: ${row.replace(/<[^>]*>/g, ' ').trim().slice(0, 80)}`);
      }
    }

    const prose = html.replace(/<pre>.*?<\/pre>/gs, '');
    if (prose.includes('&lt;!--')) errors.push(`${file}: an HTML comment shows as text. Do not put it inside backticks`);
    const left = /(?:`|\*\*|\]\()[^<]{0,60}/.exec(prose.replace(/<code>.*?<\/code>/gs, '').replace(/<[^>]*>/g, ''));
    if (left) errors.push(`${file}: Markdown shows as text: ${left[0]}`);

    for (const [, href] of prose.matchAll(/<a href="([^"]*)"/g)) {
      const inSite = /^#([^/]*)(?:\/(.*))?$/.exec(href!);
      const inRepo = /^https:\/\/github\.com\/xarhang\/bareJS\/(?:blob|tree)\/main\/([^#]*)/.exec(href!);
      if (inSite) {
        const target = byKey.get(inSite[1]!);
        if (!target || (inSite[2] && !target.anchors.has(inSite[2]))) errors.push(`${file}: link to a heading that does not exist: ${href}`);
      } else if (inRepo && !existsSync(join(root, inRepo[1]!))) {
        errors.push(`${file}: link to a file that does not exist: ${inRepo[1]}`);
      }
    }
  }
  return errors;
}
