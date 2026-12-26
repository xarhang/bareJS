/**
 * Renders every page of the documentation website with its own `docs/docs-render.js` and checks the result
 * (part of `bun run test:docs`): tables have whole rows, no Markdown or comment is left as text, and every
 * link leads to a heading, a file of this repository or another website. Files that the two HTML pages load
 * must exist and be published by `.github/workflows/docs.yml`, which copies a fixed list.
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

/** Pictures, scripts and links of index.html and docs.html that the published website would not have. */
function verifyPageFiles(root: string): string[] {
  const errors: string[] = [];
  const workflow = readFileSync(join(root, '.github/workflows/docs.yml'), 'utf8');
  const words = new Set(workflow.split(/\s+/));
  const added = /^\s*git add (.*)$/m.exec(workflow)?.[1]!.split(/\s+/) ?? [];

  for (const page of ['docs/index.html', 'docs/docs.html']) {
    const html = readFileSync(join(root, page), 'utf8');
    for (const [, url] of html.matchAll(/\s(?:src|href|content)="((?:\.\/|https:\/\/xarhang\.github\.io\/bareJS\/)[^"?#]*)/g)) {
      const path = url!.replace(/^(?:\.\/|https:\/\/xarhang\.github\.io\/bareJS\/)/, '');
      if (!path) continue;
      // llms-full.txt is made by the workflow. llms.txt and docs/ are at the root of the repository
      if (path !== 'llms-full.txt' && !existsSync(join(root, 'docs', path)) && !existsSync(join(root, path))) {
        errors.push(`${page}: file does not exist: ${url}`);
        continue;
      }
      const folder = path.slice(0, path.lastIndexOf('/') + 1);
      const copied = ['/tmp/site/', '/tmp/gh-pages/'].every((to) => words.has(to + path) || (folder && words.has(to + folder)));
      if (!copied || !added.some((entry) => entry === path || (entry.endsWith('/') && path.startsWith(entry)))) {
        errors.push(`${page}: ${url} is not published. Add it to .github/workflows/docs.yml`);
      }
    }
  }
  return errors;
}

export function verifySite(root = process.cwd()): string[] {
  const errors = verifyPageFiles(root);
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
