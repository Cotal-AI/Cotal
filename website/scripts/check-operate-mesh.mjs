import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const artifact = path => readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const slugs = [
  'self-hosted-mesh',
  'define-a-team',
  'watch-a-mesh',
  'operate-and-upgrade',
  'architecture',
];
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};
const findArticle = tree => elements(tree).find(node => attr(node, 'id') === 'nd-page');
const articles = new Map(slugs.map(slug => [slug, elements(findArticle(parse(artifact(`docs/${slug}/index.html`))))]));

for (const [slug, nodes] of articles) {
  assert.equal(nodes.filter(node => node.tagName === 'h1').length, 1, `one page title: ${slug}`);
  for (const node of nodes) {
    const href = attr(node, 'href');
    if (!href || node.tagName !== 'a') continue;
    const url = new URL(href, `https://docs.cotal.ai/docs/${slug}/`);
    const target = url.pathname.match(/^\/docs\/([^/]+)\/$/)?.[1];
    if (url.origin !== 'https://docs.cotal.ai' || !articles.has(target) || !url.hash) continue;
    assert(
      articles.get(target).some(element => attr(element, 'id') === decodeURIComponent(url.hash.slice(1))),
      `${slug} links to an existing section: ${href}`,
    );
  }
  const markdown = artifact(`docs/${slug}.md`);
  assert(markdown.startsWith('# '), `Markdown has its title: ${slug}`);
  assertPlainMarkdown(markdown, slug);
  assert(!/^> \*\*Guide\*\*|^> Informative/m.test(markdown), `classification stays in metadata: ${slug}`);
}

const redirects = artifact('_redirects');
for (const [oldSlug, target] of [
  ['setup', '/docs/self-hosted-mesh/'],
  ['run-a-mesh', '/docs/self-hosted-mesh/'],
  ['register-a-mesh', '/docs/self-hosted-mesh/'],
  ['console', '/docs/watch-a-mesh/'],
  ['web-dashboard', '/docs/watch-a-mesh/'],
  ['deploy', '/docs/operate-and-upgrade/'],
  ['backup-a-mesh', '/docs/operate-and-upgrade/'],
  ['recover-a-mesh', '/docs/operate-and-upgrade/'],
  ['upgrade-cotal', '/docs/operate-and-upgrade/'],
]) {
  assert(redirects.includes(`/docs/${oldSlug}/ ${target} 301`), `legacy redirect: /docs/${oldSlug}/`);
}

const { navigation } = await import('../src/generated/navigation.mjs');
const homes = new Map();
const visit = (nodes, path) => {
  for (const node of nodes) {
    if (node.kind === 'group') visit(node.children, [...path, node.title]);
    else {
      assert(!homes.has(node.url), `one navigation home: ${node.url}`);
      homes.set(node.url, path.join(' / '));
    }
  }
};
for (const section of navigation) visit(section.children, [section.title]);
for (const slug of slugs) {
  assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Self-hosted', `home for ${slug}`);
}
console.log(`check-operate-mesh: ${slugs.length} self-hosted guides, legacy redirects, Markdown and navigation verified`);
