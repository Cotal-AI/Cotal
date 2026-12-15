import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const artifact = path => readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const slugs = [
  'self-hosted-mesh',
  'launch-agents',
  'define-a-team',
  'watch-a-mesh',
  'operate-and-upgrade',
  'architecture',
];
// The focused guides from the previous site, published again so their URLs and fragments keep working.
const inDepth = ['setup', 'run-a-mesh', 'register-a-mesh', 'console', 'web-dashboard', 'remote-supervision', 'supervise-processes', 'deploy', 'backup-a-mesh', 'recover-a-mesh', 'upgrade-cotal'];
const legacyAnchors = JSON.parse(readFileSync(new URL('./fixtures/operate-legacy-anchors.json', import.meta.url), 'utf8'));
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};
const findArticle = tree => elements(tree).find(node => attr(node, 'id') === 'nd-page');
const articles = new Map([...slugs, ...inDepth].map(slug => [slug, elements(findArticle(parse(artifact(`docs/${slug}/index.html`))))]));
let fragments = 0;
for (const slug of ['launch-agents', ...inDepth]) {
  for (const id of legacyAnchors[slug] ?? []) {
    assert.equal(articles.get(slug).filter(node => attr(node, 'id') === id).length, 1, `preserved fragment: ${slug}/#${id}`);
    fragments++;
  }
}
assert(fragments > 50, `legacy fragments checked: ${fragments}`);
// Shipped CLI output links here (implementations/cli/src/lib/systemd-supervision.ts).
assert.equal(articles.get('run-a-mesh').filter(node => attr(node, 'id') === 'supervising-the-detached-stack').length, 1, 'shipped deep link: run-a-mesh/#supervising-the-detached-stack');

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
for (const slug of inDepth) {
  assert(!redirects.split('\n').some(line => line.startsWith(`/docs/${slug}/ `)), `published, not redirected: /docs/${slug}/`);
  assert(redirects.includes(`/${slug}/ /docs/${slug}/ 301`), `root alias: /${slug}/`);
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
for (const slug of inDepth) {
  assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Self-hosted / Self-hosted in depth', `home for ${slug}`);
}
console.log(`check-operate-mesh: ${slugs.length} self-hosted guides, ${inDepth.length} in-depth guides, ${fragments} legacy fragments, Markdown and navigation verified`);
