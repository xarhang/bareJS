/**
 * Markdown to HTML for docs.html. A plain script without dependencies: `scripts/verify-site.ts` runs it too,
 * to check every page of the website.
 */
const REPO_FILES = 'https://github.com/xarhang/bareJS/blob/main/';

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The id of a heading on the website. */
function slugify(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
}

/** The anchor that GitHub gives to the same heading. Links in the Markdown files use this one. */
function githubSlug(text) {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
}

function plainTitle(md) {
  return md.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[`*]/g, '');
}

/** Turns a link of a Markdown file into one that works on the website. */
function resolveLink(href, docKey) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return { href, external: true };
  if (href.startsWith('#')) return { href: `#${docKey}/${href.slice(1)}`, external: false };
  const [path, anchor] = href.split('#');
  const page = /^(?:\.\/)?(?:docs\/)?([a-z0-9-]+)\.md$/.exec(path);
  if (page && typeof DOCS === 'object' && DOCS[page[1]]) {
    return { href: `#${page[1]}${anchor ? '/' + anchor : ''}`, external: false };
  }
  // Any other file is on GitHub. The pages are in docs/, llms.txt is in the root folder.
  const base = REPO_FILES + (docKey === 'llms' ? '' : 'docs/');
  return { href: new URL(href, base).href, external: true };
}

function inlineMd(text, docKey) {
  // Code first, so that nothing inside it is read as Markdown
  const code = [];
  let s = text.replace(/(`+)(.+?)\1(?!`)/g, (m, ticks, body) => {
    if (ticks.length > 1) body = body.replace(/^ (.*) $/, '$1');
    return `\u0001${code.push(`<code>${esc(body)}</code>`) - 1}\u0001`;
  });
  s = esc(s.replace(/<!--.*?-->/g, ''));
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, href) => {
    const link = resolveLink(href, docKey);
    // Kept apart, so that `*` or `_` in an address stays as it is
    const open = code.push(`<a href="${link.href}"${link.external ? ' target="_blank" rel="noopener"' : ''}>`) - 1;
    return `\u0001${open}\u0001${label}</a>`;
  });
  s = s.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s.replace(/\u0001(\d+)\u0001/g, (m, n) => code[n]);
}

/** Cells of a table row. `\|` is a `|` inside a cell. */
function splitRow(row) {
  return row.trim().replace(/\\\|/g, '\u0002').replace(/^\|/, '').replace(/\|$/, '')
    .split('|').map((c) => c.trim().replace(/\u0002/g, '|'));
}

function highlightCode(raw, lang) {
  const l = (lang || '').toLowerCase();
  const s = esc(raw);
  if (l === 'bash' || l === 'sh' || l === 'shell') {
    return s.replace(/(#[^\n]*)|(&#39;[^&#39;\n]*&#39;|'[^'\n]*'|"[^"\n]*")|\b(bun|bunx|npm|npx|pnpm|yarn|node|deno|git|curl|wrangler|docker)\b/g, (m, cm, str, kw) => {
      if (cm) return `<span class="tok-cm">${cm}</span>`;
      if (str) return `<span class="tok-str">${str}</span>`;
      if (kw) return `<span class="tok-kw">${kw}</span>`;
      return m;
    });
  }
  if (l === 'json') {
    return s.replace(/("(?:\\.|[^"\\])*")\s*:|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|\b(\d+(?:\.\d+)?)\b/g, (m, key, str, kw, num) => {
      if (key) return `<span class="tok-ty">${key}</span>:`;
      if (str) return `<span class="tok-str">${str}</span>`;
      if (kw) return `<span class="tok-kw">${kw}</span>`;
      if (num) return `<span class="tok-num">${num}</span>`;
      return m;
    });
  }
  if (l === 'ts' || l === 'tsx' || l === 'typescript' || l === 'js' || l === 'jsx' || l === 'javascript' || l === '') {
    return s.replace(
      /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\b(import|export|from|default|const|let|var|function|async|await|return|if|else|for|of|in|while|try|catch|finally|throw|new|class|extends|implements|interface|type|as|typeof|keyof|true|false|null|undefined|void|readonly)\b|\b(string|number|boolean|unknown|any|never|object|Promise|Response|Request|Headers|ReadableStream|AbortSignal|CryptoKey|Date|Map|Set|URL|Buffer|Uint8Array|[A-Z][A-Za-z0-9_]*)\b|\b([a-z_$][A-Za-z0-9_$]*)(?=\s*\()|\b(\d[\d_]*(?:\.\d+)?)\b/g,
      (m, cm, str, kw, ty, fn, num) => {
        if (cm) return `<span class="tok-cm">${cm}</span>`;
        if (str) return `<span class="tok-str">${str}</span>`;
        if (kw) return `<span class="tok-kw">${kw}</span>`;
        if (ty) return `<span class="tok-ty">${ty}</span>`;
        if (fn) return `<span class="tok-fn">${fn}</span>`;
        if (num) return `<span class="tok-num">${num}</span>`;
        return m;
      }
    );
  }
  return s;
}

const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;

/** Reads the list that starts at `lines[i]`, with the lists inside it. */
function renderList(lines, i, docKey) {
  const first = LIST_ITEM.exec(lines[i]);
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  while (i < lines.length && lines[i].trim() !== '' && !lines[i].trim().startsWith('```')) {
    const m = LIST_ITEM.exec(lines[i]);
    if (m && m[1].length > indent && items.length) {
      const inner = renderList(lines, i, docKey);
      items[items.length - 1].inner += inner.html;
      i = inner.next;
    } else if (m) {
      if (m[1].length < indent || /\d/.test(m[2]) !== ordered) break;
      items.push({ text: m[3], inner: '' });
      i++;
    } else if (/^\s/.test(lines[i])) {
      items[items.length - 1].text += ' ' + lines[i].trim(); // the item goes on in this line
      i++;
    } else break;
  }
  const tag = ordered ? 'ol' : 'ul';
  const start = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : '';
  const body = items.map((it) => `<li>${inlineMd(it.text, docKey)}${it.inner}</li>`).join('');
  return { html: `<${tag}${start}>${body}</${tag}>`, next: i };
}

/** Returns the page, its table of contents, and the text under each heading for the search. */
function renderMarkdown(md, docKey) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  let html = '';
  const toc = [];
  const sections = [];
  const seenIds = {};
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim().split(/\s+/)[0] || '';
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) codeLines.push(lines[i++]);
      i++;
      const langLabel = lang ? `<span class="code-lang">${esc(lang)}</span>` : '';
      html += `<div class="code-wrap">${langLabel}<button class="code-copy" onclick="copyCode(this)">Copy</button><pre><code>${highlightCode(codeLines.join('\n'), lang)}</code></pre></div>`;
      continue;
    }

    if (line.trim() === '' || /^\s*<!--.*-->\s*$/.test(line)) {
      i++;
      continue;
    }

    // The place of a heading that had another name before, so that old links still work
    const oldName = /^<a id="([\w-]+)"><\/a>$/.exec(line);
    if (oldName) {
      html += `<a id="${slugify(oldName[1])}" data-anchor="${oldName[1]}"></a>`;
      i++;
      continue;
    }

    if (/^---+$/.test(line.trim())) {
      html += '<hr />';
      i++;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const lvl = heading[1].length;
      const title = plainTitle(heading[2]);
      let id = slugify(title);
      seenIds[id] = (seenIds[id] || 0) + 1;
      if (seenIds[id] > 1) id += '-' + seenIds[id];
      if (lvl === 2 || lvl === 3) toc.push({ lvl, id, title });
      sections.push({ id, title, line: i });
      html += `<h${lvl} id="${id}" data-anchor="${esc(githubSlug(title))}">${inlineMd(heading[2], docKey)}</h${lvl}>`;
      i++;
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const cells = (row, tag) => splitRow(row).map((c) => `<${tag}>${inlineMd(c, docKey)}</${tag}>`).join('');
      const head = cells(line, 'th');
      i += 2;
      let rows = '';
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') rows += `<tr>${cells(lines[i++], 'td')}</tr>`;
      html += `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
      continue;
    }

    if (LIST_ITEM.test(line)) {
      const list = renderList(lines, i, docKey);
      html += list.html;
      i = list.next;
      continue;
    }

    if (line.startsWith('>')) {
      const quote = [];
      while (i < lines.length && lines[i].startsWith('>')) quote.push(lines[i++].replace(/^>\s?/, ''));
      html += `<blockquote>${inlineMd(quote.join(' ').trim(), docKey)}</blockquote>`;
      continue;
    }

    const para = [line];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].trim().startsWith('```') &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^---+$/.test(lines[i].trim()) &&
      !LIST_ITEM.test(lines[i]) &&
      !lines[i].startsWith('>')
    ) para.push(lines[i++]);
    html += `<p>${inlineMd(para.join(' '), docKey)}</p>`;
  }

  return {
    html,
    toc,
    sections: sections.map((s, n) => ({
      id: s.id,
      title: s.title,
      text: lines.slice(s.line + 1, sections[n + 1]?.line).join('\n').toLowerCase()
    }))
  };
}

/** Sections that contain every word of the query, the best first. */
function searchSections(index, query) {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = [];
  for (const entry of index) {
    const title = entry.title.toLowerCase();
    if (!words.every((w) => title.includes(w) || entry.text.includes(w))) continue;
    let score = Math.min(entry.text.split(q).length - 1, 9);
    if (title.includes(q)) score += 100;
    else if (words.every((w) => title.includes(w))) score += 50;
    if (entry.docKey === 'llms') score -= 5; // written for AI tools, the pages say the same
    hits.push({ entry, score });
  }
  return hits.sort((a, b) => b.score - a.score).map((h) => h.entry);
}
