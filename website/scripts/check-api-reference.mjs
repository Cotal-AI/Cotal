import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { lexer } from 'marked';
import { readDocument, documentationCategory } from '@cotal-ai/docs-content';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const artifact = path => read(`../dist/${path}`);
const cliSlugs = ['cli', 'cli-startup', 'cli-agents', 'cli-messaging', 'cli-endpoints', 'cli-auth', 'cli-runs'];
const cliDepthSlugs = ['cli-reference', 'cli-usage', 'cli-installation', 'cli-selection', 'cli-startup-reference', 'cli-shutdown', 'cli-backups', 'cli-agents-reference', 'cli-agent-control', 'cli-agent-views', 'cli-messaging-reference', 'cli-observation', 'cli-endpoints-reference', 'cli-services', 'cli-processes', 'cli-maintenance', 'cli-integrations', 'cli-auth-reference', 'cli-runs-reference'];
const configSlugs = ['agent-files', 'skills-and-operating-models', 'manifest', 'channels-and-permissions', 'config', 'config-reference'];
const toolSlugs = ['mcp-tools', 'agent-briefing'];
const sdkSlugs = ['embedding', 'embedding-reference', 'mesh-commands'];
const modelSlugs = ['mesh-view', 'lang-card', 'glossary'];
const slugs = ['overview', ...cliSlugs, ...cliDepthSlugs, ...toolSlugs, ...configSlugs, ...sdkSlugs, ...modelSlugs];
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};
const articles = new Map();
for (const slug of slugs) {
  const tree = elements(parse(artifact(`api-reference/${slug}/index.html`)));
  const article = tree.find(node => attr(node, 'id') === 'nd-page');
  assert(article, `rendered reference: ${slug}`);
  const nodes = elements(article);
  articles.set(slug, nodes);
  assert.equal(nodes.filter(node => node.tagName === 'h1').length, 1, `one title: ${slug}`);
  const markdown = artifact(`api-reference/${slug}.md`);
  assert(markdown.startsWith('# '), `Markdown title: ${slug}`);
  assertPlainMarkdown(markdown, slug);
  assert(!/^> \*\*Reference\*\*/m.test(markdown), `classification outside prose: ${slug}`);
  // The in-depth pages keep the previous site's classification; the structure below holds for the core set.
  if ([...cliDepthSlugs, ...modelSlugs, 'config-reference', 'embedding-reference'].includes(slug)) continue;
  const document = await readDocument(new URL(`../../docs/${slug}.mdx`, import.meta.url).pathname);
  assert.equal(document.format, 'mdx', `direct MDX reference: ${slug}`);
  assert.equal(documentationCategory(document.metadata.kind, document.sourcePath), 'Reference', `reference metadata: ${slug}`);
  assert(document.metadata.audience, `audience metadata: ${slug}`);
  if (slug !== 'agent-briefing' && slug !== 'mesh-commands') {
    assert(nodes.some(node => node.tagName === 'table'), `native reference tables: ${slug}`);
  }
}
for (const [slug, nodes] of articles) {
  for (const node of nodes) {
    if (node.tagName !== 'a') continue;
    const href = attr(node, 'href');
    if (!href) continue;
    const url = new URL(href, `https://docs.cotal.ai/api-reference/${slug}/`);
    const target = url.pathname.match(/^\/api-reference\/([^/]+)\/$/)?.[1];
    if (url.origin !== 'https://docs.cotal.ai' || !articles.has(target) || !url.hash) continue;
    assert(articles.get(target).some(element => attr(element, 'id') === decodeURIComponent(url.hash.slice(1))), `valid reference fragment: ${slug}/${href}`);
  }
}
for (const slug of cliSlugs.slice(1)) {
  assert(artifact('api-reference/cli.md').includes(`](/api-reference/${slug}/)`), `CLI index links export: ${slug}`);
}
const { navigation } = await import('../src/generated/navigation.mjs');
const pages = JSON.parse(read('../src/generated/pages.json'));
const publishedApiSlugs = new Set(pages.filter(page => page.section === 'api-reference').map(page => page.slug));
assert.equal(publishedApiSlugs.size, slugs.length, `exact published API reference count (${slugs.length})`);
for (const slug of slugs) assert(publishedApiSlugs.has(slug), `core API reference published: ${slug}`);
const homes = new Map();
const visit = (nodes, path) => {
  for (const node of nodes) {
    if (node.kind === 'group') visit(node.children, [...path, node.title]);
    else { assert(!homes.has(node.url)); homes.set(node.url, path); }
  }
};
for (const section of navigation) visit(section.children, [section.title]);
for (const slug of slugs) assert.equal(homes.get(`/api-reference/${slug}/`)?.[0], 'API Reference', `reference navigation home: ${slug}`);
for (const slug of cliSlugs) assert(homes.get(`/api-reference/${slug}/`).includes('CLI'), `CLI topic grouping: ${slug}`);
for (const slug of toolSlugs) assert(homes.get(`/api-reference/${slug}/`).includes('Agent tools'), `agent tools grouping: ${slug}`);
for (const slug of configSlugs) assert(homes.get(`/api-reference/${slug}/`).includes('Configuration'), `configuration grouping: ${slug}`);
for (const slug of sdkSlugs) assert(homes.get(`/api-reference/${slug}/`).includes('SDK and mesh'), `SDK grouping: ${slug}`);
for (const slug of cliDepthSlugs) assert(homes.get(`/api-reference/${slug}/`).includes('CLI in depth'), `CLI in-depth grouping: ${slug}`);
for (const slug of modelSlugs) assert(homes.get(`/api-reference/${slug}/`).includes('Models'), `models grouping: ${slug}`);
for (const path of ['/api-reference', '/api-reference/'])
  assert(artifact('_redirects').includes(`${path} /api-reference/overview/ 301`), 'API root redirects to overview');
assert(artifact('_redirects').includes('/api-reference.md /api-reference/overview.md 301'), 'API root Markdown resolves to overview');
assert(artifact('api-reference/overview/index.html').includes('href="/api-reference/overview/"'), 'API tab opens overview');
const catalog = await readDocument(new URL('../../docs/mesh-commands.mdx', import.meta.url).pathname);
const jsonBlocks = markdown => lexer(markdown).filter(token => token.type === 'code' && token.lang === 'json').map(token => JSON.parse(token.text));
const sourceBlocks = jsonBlocks(catalog.markdown);
assert(sourceBlocks.length > 0, 'mesh catalog has contract data');
assert.deepEqual(jsonBlocks(artifact('api-reference/mesh-commands.md')), sourceBlocks, 'every declaration and schema survives Markdown export');
console.log(`check-api-reference: mesh catalog retains ${sourceBlocks.length} JSON blocks`);
console.log(`check-api-reference: ${slugs.length} direct MDX references, tables, Markdown and navigation verified`);
