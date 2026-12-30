// Publishes one long Markdown document as several pages. An agent reads a page in one piece and
// drops what does not fit, so no page may carry more text than BUDGET characters.
//
// The source stays one file. Each H2 section becomes a page. A section over the budget publishes
// its H3 sections as pages of their own and keeps a short page that lists them. A page that is
// still over the budget, because its section has no smaller sections, continues on numbered parts
// cut between blocks. Headings move up so every page starts at H2 under its title, and they keep
// their text, so a heading keeps the anchor it has in the one-page document.

/** The most characters of Markdown one published page may hold. */
export const BUDGET = 90_000;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^(#{1,6})(\s+.*)$/;

/** Calls `visit(line, index)` for each line outside a fenced code block. @param {string[]} lines */
function outsideFences(lines, visit) {
  let fence;
  lines.forEach((line, index) => {
    const marker = FENCE.exec(line);
    if (marker) {
      if (!fence) fence = { char: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.char && marker[1].length >= fence.length) fence = undefined;
      return;
    }
    if (!fence) visit(line, index);
  });
}

/**
 * The text before the first heading of `depth`, and the sections those headings open.
 * @param {string} body @param {number} depth
 * @returns {{ preamble: string, sections: { heading: string, body: string }[] }}
 */
export function sections(body, depth) {
  const lines = body.split('\n');
  const starts = [];
  outsideFences(lines, (line, index) => {
    const heading = HEADING.exec(line);
    if (heading && heading[1].length === depth) starts.push(index);
  });
  const text = (from, to) => lines.slice(from, to).join('\n').trim();
  return {
    preamble: text(0, starts[0] ?? lines.length),
    sections: starts.map((start, i) => ({
      heading: lines[start].slice(depth).trim(),
      body: text(start + 1, starts[i + 1] ?? lines.length),
    })),
  };
}

/** Moves every heading up by `levels`, never above H2. @param {string} body @param {number} levels */
export function promote(body, levels) {
  const lines = body.split('\n');
  outsideFences(lines, (line, index) => {
    const heading = HEADING.exec(line);
    if (heading) lines[index] = '#'.repeat(Math.max(2, heading[1].length - levels)) + heading[2];
  });
  return lines.join('\n');
}

const TABLE_RULE = /^\|[\s:|-]+$/;
const BULLET = /^[-*+]\s/;

/**
 * The lines a part may start at, each with the lines to repeat above it. A part starts at a block
 * at the left margin, at a bullet there, or at a table row, which repeats the table's head. A
 * numbered line is no start by itself: inside a paragraph it is text, and it would open a list.
 * @param {string[]} lines @returns {Map<number, string[]>}
 */
function cutPoints(lines) {
  const cuts = new Map();
  let table;
  outsideFences(lines, (line, index) => {
    if (!line.startsWith('|')) table = undefined;
    else if (!lines[index - 1]?.startsWith('|')) table = index;
    if (index === 0) return;
    if (table !== undefined && index > table) {
      if (index > table + 2 && TABLE_RULE.test(lines[table + 1])) cuts.set(index, lines.slice(table, table + 2));
    } else if (BULLET.test(line) || (lines[index - 1].trim() === '' && /^\S/.test(line))) cuts.set(index, []);
  });
  return cuts;
}

/**
 * Cuts a body over the budget into parts of about equal size, so no list item, table row, quote
 * or code block is cut. A body with no line to cut at stays whole.
 * @param {string} body @param {number} budget @returns {string[]}
 */
export function parts(body, budget) {
  if (body.length <= budget) return [body];
  const lines = body.split('\n');
  const offsets = [];
  let offset = 0;
  for (const line of lines) { offsets.push(offset); offset += line.length + 1; }
  const cuts = cutPoints(lines);
  const nearest = target => [...cuts.keys()].reduce((best, cut) => Math.abs(offsets[cut] - target) < Math.abs(offsets[best] - target) ? cut : best);
  for (let count = Math.ceil(body.length / budget); cuts.size && count <= cuts.size + 1; count++) {
    const chosen = new Set(Array.from({ length: count - 1 }, (_, k) => nearest((body.length * (k + 1)) / count)));
    const edges = [0, ...[...chosen].sort((a, b) => a - b), lines.length];
    const result = edges.slice(1).map((edge, i) => [...(cuts.get(edges[i]) ?? []), ...lines.slice(edges[i], edge)].join('\n').trim());
    if (result.every(part => part.length <= budget)) return result;
  }
  return [body];
}

/** A heading's words without Markdown marks. @param {string} heading */
const plain = heading => heading.replace(/\s+\[#[^\]]+\]\s*$/, '').replace(/[`*_]/g, '').replace(/\s+/g, ' ').trim();

/** A page's address word. A trailing note in brackets, such as a version, is left out so the address outlives it. */
const slugOf = title => title.replace(/\s*\([^)]*\)\s*$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * @typedef {object} SplitPage
 * @property {string} slug     The page's address word, unique in the document.
 * @property {string} title    Plain-text title.
 * @property {string} content  The page's Markdown, headings moved up, without its title.
 * @property {string} [heading] The source heading this page opens with, for the page that carries it.
 */
/** @typedef {{ kind: 'page', slug: string } | { kind: 'group', title: string, children: SplitNavigation[] }} SplitNavigation */

/**
 * @param {string} content  The document without its H1 title.
 * @param {{ budget?: number, href: (slug: string) => string }} options  `href` gives a page's address.
 * @returns {{ index: string, pages: SplitPage[], navigation: SplitNavigation[] }}
 *   `index` lists every page and follows the text before the first section.
 */
export function splitDocument(content, { budget = BUDGET, href }) {
  /** @type {SplitPage[]} */
  const pages = [];
  /** @type {SplitNavigation[]} */
  const navigation = [];
  const listing = [];
  const link = (page, indent) => `${indent}- [${page.title}](${href(page.slug)})`;

  /** Adds a section's page, or its numbered parts when it is over the budget. */
  const publish = (heading, body, levels, indent, nav) => {
    const title = plain(heading);
    const slug = slugOf(title);
    const bodies = parts(promote(body, levels), budget);
    const added = bodies.map((text, i) => ({
      slug: i ? `${slug}-part-${i + 1}` : slug,
      title: bodies.length > 1 ? `${title} (part ${i + 1} of ${bodies.length})` : title,
      content: text,
      ...(i ? {} : { heading }),
    }));
    added.forEach((page, i) => {
      const next = added[i + 1];
      if (next) page.content += `\n\nContinues in [${next.title}](${href(next.slug)}).`;
      pages.push(page);
      nav.push({ kind: 'page', slug: page.slug });
      listing.push(link(page, indent));
    });
  };

  const top = sections(content, 2);
  for (const section of top.sections) {
    const inner = sections(section.body, 3);
    if (section.body.length <= budget || inner.sections.length === 0) {
      publish(section.heading, section.body, 1, '', navigation);
      continue;
    }
    // Over the budget: its H3 sections become pages, and its own page keeps the opening text and lists them.
    const title = plain(section.heading);
    const own = { slug: slugOf(title), title, content: '', heading: section.heading };
    const children = [{ kind: 'page', slug: own.slug }];
    pages.push(own);
    listing.push(link(own, ''));
    const first = pages.length;
    for (const child of inner.sections) publish(child.heading, child.body, 2, '  ', children);
    own.content = [promote(inner.preamble, 1), 'This section is published one subsection per page:',
      pages.slice(first).map(page => link(page, '')).join('\n')].filter(Boolean).join('\n\n');
    navigation.push({ kind: 'group', title, children });
  }

  const seen = new Set();
  for (const page of pages) {
    if (!page.slug || seen.has(page.slug)) throw new Error(`two sections would publish at one address: ${page.slug || page.title}`);
    seen.add(page.slug);
  }
  return { index: [top.preamble, listing.join('\n')].filter(Boolean).join('\n\n'), pages, navigation };
}
