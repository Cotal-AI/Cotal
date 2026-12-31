import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const artifact = (path) =>
  readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const pages = JSON.parse(
  readFileSync(new URL('../src/generated/pages.json', import.meta.url)),
);

const quickstart = artifact('docs/getting-started/index.html');
assert(
  /class="[^"]*fd-steps/.test(quickstart),
  'Quickstart renders native Fumadocs steps',
);
assert(
  quickstart.includes('data-card="true"'),
  'Quickstart next steps render native Fumadocs cards',
);

for (const label of [
  'Get started',
  'Agents',
  'Connect your AI apps',
  'Integrations',
  'Workspace',
  'Self-hosted',
  'Resources',
  'In depth',
  'Specification',
  'Project',
]) {
  assert(quickstart.includes(label), `sidebar includes ${label}`);
}

const getStartedSlugs = [
  'what-is-cotal',
  'getting-started',
  'installation',
  'computers',
  'headless-cli',
  'concepts',
];
for (const slug of getStartedSlugs) {
  const source = readFileSync(new URL(`../../docs/${slug}.mdx`, import.meta.url), 'utf8');
  const markdown = artifact(`docs/${slug}.md`);
  assertPlainMarkdown(markdown, slug);
  assert(/^---\n/.test(source), `authored frontmatter: ${slug}`);
  assert(/^kind: /m.test(source) && /^audience: /m.test(source), `classification metadata: ${slug}`);
  assert(!/^> Informative/m.test(markdown), `classification stays out of prose: ${slug}`);
  for (const [, title, href] of source.matchAll(/<Card title="([^"]+)" href="([^"]+)">/g)) {
    assert(markdown.includes(`[${title}](`), `card title in Markdown: ${slug}/${title}`);
    if (/^https?:\/\//.test(href)) continue;
    const target = pages.find(page => page.slug === href.replace(/\.mdx?$/, '').toLowerCase());
    assert(target && markdown.includes(`](${target.url})`), `card destination in Markdown: ${slug}/${href}`);
  }
}

const { navigation } = await import('../src/generated/navigation.mjs');
const homes = new Map();
const collect = (nodes, path) => {
  for (const node of nodes) {
    if (node.kind === 'group') collect(node.children, [...path, node.title]);
    else {
      assert(!homes.has(node.url), `one navigation home: ${node.url}`);
      homes.set(node.url, path.join(' / '));
    }
  }
};
for (const section of navigation) collect(section.children, [section.title]);
assert.equal(homes.size, pages.length, 'every page has a navigation home');
for (const page of pages) {
  assert(homes.has(page.url), `navigation includes ${page.url}`);
}
for (const slug of getStartedSlugs) {
  assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Get started', `home for ${slug}`);
}
const specSections = pages.filter(p => p.section === 'docs' && p.slug.startsWith('spec-')).length;
assert(specSections > 20, 'the specification is published one section per page');
assert.equal(pages.filter(p => p.section === 'docs').length - specSections, 96, '95 authored Docs pages + docs-for-agents published');
assert.equal(pages.filter(p => p.section === 'api-reference').length, 41, '41 API Reference pages published');
console.log(
  `check-start-here: ${getStartedSlugs.length} Get started pages, ${pages.length} unique navigation homes verified`,
);
