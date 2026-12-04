import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'parse5';
import { assertPlainMarkdown } from './assert-plain-markdown.mjs';

const artifact = path => readFileSync(new URL(`../dist/${path}`, import.meta.url), 'utf8');
const workspaceSlugs = ['spaces-and-teams', 'access-and-permissions', 'modules', 'security'];
const inDepthInternals = [
  'delivery-service-reference',
  'identity-authority',
  'identity-user-auth',
  'identity-service-auth',
  'security-boundaries',
  'control-discovery',
  'control-lifecycle',
  'workflow-operations',
  'workflow-runtime',
  'workflow-effects',
];
// Concept pages that keep their /docs/ URLs from before the restructure, now under In depth.
const inDepthConcepts = {
  'presence-and-delivery': 'Message delivery',
  'delivery-daemon': 'Message delivery',
  transport: 'Message delivery',
  'control-surface': 'Agent coordination',
};
const attr = (node, name) => node.attrs?.find(attribute => attribute.name === name)?.value;
const elements = (node, result = []) => {
  if (node.tagName) result.push(node);
  for (const child of node.childNodes ?? []) elements(child, result);
  return result;
};

for (const slug of workspaceSlugs) {
  const nodes = elements(parse(artifact(`docs/${slug}/index.html`)));
  const page = nodes.find(node => attr(node, 'id') === 'nd-page');
  assert(page, `rendered article: ${slug}`);
  assert.equal(elements(page).filter(node => node.tagName === 'h1').length, 1, `one title: ${slug}`);
  const markdown = artifact(`docs/${slug}.md`);
  assert(markdown.startsWith('# '), `complete Markdown title: ${slug}`);
  assertPlainMarkdown(markdown, slug);
}

const redirects = artifact('_redirects');
for (const slug of [...inDepthInternals, ...Object.keys(inDepthConcepts)]) {
  assert(!redirects.split('\n').some(line => line.startsWith(`/docs/${slug}/ `)), `in-depth page published: ${slug}`);
}
for (const slug of Object.keys(inDepthConcepts)) assert(redirects.includes(`/${slug}/ /docs/${slug}/ 301`), `in-depth concept root alias: ${slug}`);
for (const slug of inDepthInternals) {
  assert(redirects.includes(`/api-reference/${slug}/ /docs/${slug}/ 301`), `in-depth reference api-ref alias: ${slug}`);
}

const { navigation } = await import('../src/generated/navigation.mjs');
const homes = new Map();
const visit = (nodes, path) => {
  for (const node of nodes) {
    if (node.kind === 'group') visit(node.children, [...path, node.title]);
    else homes.set(node.url, path.join(' / '));
  }
};
for (const root of navigation) visit(root.children, [root.title]);
for (const slug of workspaceSlugs) {
  assert.equal(homes.get(`/docs/${slug}/`), 'Docs / Workspace', `workspace navigation home: ${slug}`);
}
for (const slug of inDepthInternals) {
  assert(homes.get(`/docs/${slug}/`)?.startsWith('Docs / In depth / '), `in-depth navigation home: ${slug}`);
}
for (const [slug, folder] of Object.entries(inDepthConcepts)) {
  assert.equal(homes.get(`/docs/${slug}/`), `Docs / In depth / ${folder}`, `in-depth concept navigation home: ${slug}`);
}
console.log(`check-security-coordination: ${workspaceSlugs.length} Workspace pages, ${inDepthInternals.length} in-depth references, ${Object.keys(inDepthConcepts).length} in-depth concepts, Markdown and navigation verified`);
