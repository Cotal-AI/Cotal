import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const artifact = path => readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};

const tree = elements(parse(artifact('api-reference/embedding/index.html')));
const article = tree.find(node => attr(node, 'id') === 'nd-page');
assert(article, 'rendered article: embedding');
const nodes = elements(article);
assert.equal(nodes.filter(node => node.tagName === 'h1').length, 1, 'one page title: embedding');
assert(nodes.some(node => node.tagName === 'table'), 'SDK package table present');
const markdown = artifact('api-reference/embedding.md');
assert(markdown.startsWith('# '), 'Markdown title: embedding');
assertPlainMarkdown(markdown, 'embedding');
for (const pkg of ['@cotal-ai/core', '@cotal-ai/workspace', '@cotal-ai/owner-session', '@cotal-ai/lang', '@cotal-ai/seat']) {
  assert(markdown.includes(pkg), `embedding lists published package ${pkg}`);
}
const redirects = artifact('_redirects');
const pages = JSON.parse(readFileSync(new URL('../src/generated/pages.json', import.meta.url), 'utf8'));
for (const slug of ['embedding-exports', 'embedding-service-authority', 'build-a-client', 'authoring-a-connector']) {
  assert(pages.some(page => page.url === `/docs/${slug}/`), `in-depth integration page published: ${slug}`);
  assert(redirects.includes(`/api-reference/${slug}/ /docs/${slug}/ 301`), `in-depth integration page api-ref alias: ${slug}`);
}
console.log('check-build-integrations: TypeScript SDK overview, package table, Markdown and in-depth integration pages verified');
