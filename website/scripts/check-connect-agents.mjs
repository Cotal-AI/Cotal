import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';
import { brandIcons } from '../src/lib/connector-icons.mjs';

const artifact = path => readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const guides = [
  'connect-apps',
  'connect-claude',
  'connect-chatgpt',
  'connect-other-chat-apps',
  'connect-codex',
  'connect-opencode',
  'connect-more-apps',
  'connect-hermes',
  'connect-jcode',
  'connect-pi',
  'connect-mcp',
  'acp-clients',
];
const connectorRefs = [
  'connector-runtime-reference',
  ...['claude', 'opencode', 'codex', 'hermes', 'jcode', 'pi'].map(name => `${name}-connector-reference`),
];
const legacyAnchors = JSON.parse(readFileSync(new URL('./fixtures/connect-legacy-anchors.json', import.meta.url), 'utf8'));
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};

for (const slug of guides) {
  const tree = elements(parse(artifact(`docs/${slug}/index.html`)));
  const article = tree.find(node => attr(node, 'id') === 'nd-page');
  assert(article, `rendered article: ${slug}`);
  const nodes = elements(article);
  assert.equal(nodes.filter(node => node.tagName === 'h1').length, 1, `one page title: ${slug}`);
  const markdown = artifact(`docs/${slug}.md`);
  assert(markdown.startsWith('# '), `Markdown title: ${slug}`);
  assertPlainMarkdown(markdown, slug);
  if (!['connect-hermes', 'connect-jcode', 'connect-pi', 'connect-mcp', 'acp-clients'].includes(slug)) continue;
  for (const id of legacyAnchors[slug] ?? []) {
    assert.equal(nodes.filter(node => attr(node, 'id') === id).length, 1, `preserved fragment: ${slug}/#${id}`);
  }
}
// Shipped CLI output links to these sections.
for (const [slug, id] of [
  ['acp-clients', 'add-to-a-client'],
  ['connect-pi', 'load-the-extension-into-your-own-host'],
  ['connect-more-apps', 'load-the-extension-into-your-own-host'],
]) {
  const nodes = elements(parse(artifact(`docs/${slug}/index.html`)));
  assert.equal(nodes.filter(node => attr(node, 'id') === id).length, 1, `shipped deep link: ${slug}/#${id}`);
}

const redirects = artifact('_redirects');
for (const slug of connectorRefs) {
  assert(!redirects.split('\n').some(line => line.startsWith(`/docs/${slug}/ `)), `connector reference published: ${slug}`);
  assert(redirects.includes(`/api-reference/${slug}/ /docs/${slug}/ 301`), `connector reference api-ref alias: ${slug}`);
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
for (const slug of guides) assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Connect your AI apps');
for (const slug of connectorRefs) assert.equal(homes.get(`/docs/${slug}/`), 'Docs / In depth / Connector reference');

const sidebar = elements(parse(artifact('docs/connect-apps/index.html'))).find(node => attr(node, 'id') === 'nd-sidebar');
assert(sidebar, 'native docs sidebar');
for (const [slug, { src }] of brandIcons) {
  const links = elements(sidebar).filter(node => node.tagName === 'a' && attr(node, 'href') === `/docs/${slug}/`);
  assert.equal(links.length, 1, `one sidebar link: ${slug}`);
  const images = elements(links[0]).filter(node => node.tagName === 'img');
  assert.equal(images.length, 1, `one sidebar icon: ${slug}`);
  assert.equal(attr(images[0], 'src'), src);
  assert.equal(attr(images[0], 'alt'), '');
  assert.equal(attr(images[0], 'aria-hidden'), 'true');
  assert(readFileSync(new URL(`../dist${src}`, import.meta.url)).length > 0, `local icon exists: ${slug}`);
}
console.log(
  `check-connect-agents: ${guides.length} guides, ${connectorRefs.length} connector references, ${brandIcons.size} sidebar brand icons, Markdown and navigation verified`,
);
