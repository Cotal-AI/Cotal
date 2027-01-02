import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { readDocument } from '@cotal-ai/docs-content';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const artifact = path => readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const agentSlugs = ['chats-and-channels', 'agents', 'templates', 'own-skills', 'workflows'];
const integrationSlugs = ['integrations', 'integration-github', 'integration-linear', 'endpoints'];
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};

for (const slug of [...agentSlugs, ...integrationSlugs]) {
  const nodes = elements(parse(artifact(`docs/${slug}/index.html`)));
  const page = nodes.find(node => attr(node, 'id') === 'nd-page');
  assert(page, `rendered article: ${slug}`);
  const articleNodes = elements(page);
  assert.equal(articleNodes.filter(node => node.tagName === 'h1').length, 1, `one title: ${slug}`);
  const markdown = artifact(`docs/${slug}.md`);
  assert(markdown.startsWith('# '), `complete Markdown title: ${slug}`);
  assertPlainMarkdown(markdown, slug);
  const source = await readDocument(new URL(`../../docs/${slug}.mdx`, import.meta.url).pathname);
  assert.equal(source.format, 'mdx', `direct MDX: ${slug}`);
  assert(source.metadata.audience, `audience metadata: ${slug}`);
}

const { navigation } = await import('../src/generated/navigation.mjs');
const homes = new Map();
const visit = (nodes, path) => {
  for (const node of nodes) {
    if (node.kind === 'group') visit(node.children, [...path, node.title]);
    else { assert(!homes.has(node.url)); homes.set(node.url, path.join(' / ')); }
  }
};
for (const root of navigation) visit(root.children, [root.title]);
for (const slug of agentSlugs) assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Agents');
for (const slug of integrationSlugs) assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Integrations');
console.log(`check-messaging: ${agentSlugs.length} Agents pages, ${integrationSlugs.length} Integrations pages, Markdown and navigation verified`);
