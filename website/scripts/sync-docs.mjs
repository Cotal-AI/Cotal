import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, copyFileSync, cpSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marked } from 'marked';
import { parse, postprocess, preprocess } from 'micromark';
import { gfm } from 'micromark-extension-gfm';
import { mdxjs } from 'micromark-extension-mdxjs';
import { decodeString } from 'micromark-util-decode-string';
import { normalizeUri } from 'micromark-util-sanitize-uri';
import { parse as parseHtml, parseFragment } from 'parse5';
import { frontmatter, readDocument } from '@cotal-ai/docs-content';
import { brandIcons, connectorIcons } from '../src/lib/connector-icons.mjs';
import { httpReferences } from '../src/http-references.js';
import { publishHttpReferences } from './publish-http.mjs';
import { assertReferenceCurrent } from './http-api.mjs';
import { BUDGET, splitDocument } from './split-spec.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const outDir = join(here, '..', 'content');
const genDir = join(here, '..', 'src', 'generated');
const pubDir = join(here, '..', 'public');

// Where repo-relative (non-docs) links point on the web.
const GITHUB_BLOB = 'https://github.com/Cotal-AI/Cotal/blob/main';
const blobPath = new URL(`${GITHUB_BLOB}/`).pathname;

// Map a source basename (no extension) to its Fumadocs slug. README is the docs
// index (its front-door content lives on the generated landing page), so it is
// excluded from the sync and links to it go to the site root.
const slugFor = (name) => name.toLowerCase();

const page = (source) => ({ kind: 'page', source });
const group = (title, children) => ({ kind: 'group', title, children });
const navigation = [
  { section: 'docs', title: 'Docs', children: [
    group('Get started', ['what-is-cotal', 'getting-started', 'installation', 'computers', 'headless-cli', 'concepts'].map(name => page(`docs/${name}.mdx`))),
    group('Agents', [
      'chats-and-channels',
      'agents',
      'templates',
      'workflows',
    ].map(name => page(`docs/${name}.mdx`))),
    group('Connect your AI apps', [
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
    ].map(name => page(`docs/${name}.mdx`))),
    group('Integrations', [
      'integrations',
      'integration-github',
      'integration-linear',
      'endpoints',
    ].map(name => page(`docs/${name}.mdx`))),
    group('Workspace', [
      'spaces-and-teams',
      'access-and-permissions',
      'modules',
      'security',
    ].map(name => page(`docs/${name}.mdx`))),
    group('Self-hosted', [
      'self-hosted-mesh',
      'launch-agents',
      'define-a-team',
      'watch-a-mesh',
      'operate-and-upgrade',
      'architecture',
    ].map(name => page(`docs/${name}.mdx`)).concat(group('Self-hosted in depth', ['setup', 'run-a-mesh', 'register-a-mesh', 'console', 'web-dashboard', 'remote-supervision', 'supervise-processes', 'deploy', 'backup-a-mesh', 'recover-a-mesh', 'upgrade-cotal'].map(name => page(`docs/${name}.mdx`))))),
    group('Resources', [
      'examples',
      'faq',
      'troubleshooting',
      'telemetry',
    ].map(name => page(`docs/${name}.mdx`))),
    // The in-depth guides and references the task pages link to. Their folders start closed.
    group('In depth', [
      group('Connector reference', ['connector-runtime-reference', ...['claude', 'opencode', 'codex', 'hermes', 'jcode', 'pi'].map(name => `${name}-connector-reference`)].map(name => page(`docs/${name}.mdx`))),
      group('Build integrations', ['authoring-a-connector', 'build-a-client', ...['exports', 'endpoints', 'remote-clients', 'daemons', 'provisioning', 'schema-inspection', 'service-authority', 'service-custody', 'service-host', 'service-access', 'service-callers', 'manager', 'delegated-seats'].map(name => `embedding-${name}`)].map(name => page(`docs/${name}.mdx`))),
      group('Message delivery', ['presence-and-delivery', 'delivery-daemon', 'delivery-service-reference', 'artifacts', 'transport'].map(name => page(`docs/${name}.mdx`))),
      group('Identity', ['identity-authority', 'identity-user-auth', 'identity-service-auth', 'security-boundaries'].map(name => page(`docs/${name}.mdx`))),
      group('Agent coordination', ['control-surface', 'control-discovery', 'control-lifecycle', 'workflow-operations', 'workflow-runtime', 'workflow-effects'].map(name => page(`docs/${name}.mdx`))),
    ]),
    group('Specification', [page('SPEC.md')]),
    group('Project', ['roadmap', 'release', 'stability', 'setup-internals', 'upgrade-matrix', 'UPGRADING'].map(name => page(`docs/${name}.md`))),
  ] },
  { section: 'api-reference', title: 'API Reference', children: [
    page('docs/overview.mdx'),
    group('CLI', [
      page('docs/cli.mdx'),
      page('docs/cli-startup.mdx'),
      page('docs/cli-agents.mdx'),
      page('docs/cli-messaging.mdx'),
      page('docs/cli-endpoints.mdx'),
      page('docs/cli-auth.mdx'),
      page('docs/cli-runs.mdx'),
      group('CLI in depth', ['cli-reference', 'cli-usage', 'cli-installation', 'cli-selection', 'cli-startup-reference', 'cli-shutdown', 'cli-backups', 'cli-agents-reference', 'cli-agent-control', 'cli-agent-views', 'cli-messaging-reference', 'cli-observation', 'cli-endpoints-reference', 'cli-services', 'cli-processes', 'cli-maintenance', 'cli-integrations', 'cli-auth-reference', 'cli-runs-reference'].map(name => page(`docs/${name}.mdx`))),
    ]),
    group('Agent tools', [
      page('docs/mcp-tools.mdx'),
      page('docs/agent-briefing.mdx'),
    ]),
    group('Configuration', [
      page('docs/agent-files.mdx'),
      page('docs/skills-and-operating-models.mdx'),
      page('docs/manifest.mdx'),
      page('docs/channels-and-permissions.mdx'),
      page('docs/config.mdx'),
      page('docs/config-reference.mdx'),
    ]),
    group('SDK and mesh', [
      page('docs/embedding.mdx'),
      page('docs/embedding-reference.mdx'),
      page('docs/mesh-commands.mdx'),
    ]),
    group('Models', ['mesh-view', 'lang-card', 'glossary'].map(name => page(`docs/${name}.mdx`))),
  ] },
];
const publications = [];
const collectPages = (children, section) => {
  for (const node of children) {
    if (node.kind === 'group') collectPages(node.children, section);
    else publications.push({ source: node.source, section });
  }
};
for (const section of navigation) collectPages(section.children, section.section);
const referenceSources = new Set(httpReferences.map(reference => reference.docSource));
const sources = [...publications.map(page => page.source), ...referenceSources];
const sectionBySource = new Map(publications.map(page => [page.source, page.section]));
if (sectionBySource.size !== publications.length) throw new Error('page appears more than once in navigation');
const sectionFor = rel => {
  const section = sectionBySource.get(rel);
  if (!section) throw new Error(`page is absent from navigation: ${rel}`);
  return section;
};
const knownSlugs = new Map(publications.map(({ source: rel }) => [rel, `${sectionFor(rel)}/${slugFor(basename(rel).replace(/\.mdx?$/, ''))}`]));
for (const reference of httpReferences) knownSlugs.set(reference.docSource, reference.base);
if (new Set(knownSlugs.values()).size !== sources.length) throw new Error('duplicate published page URL');
const fragmentLinks = [];
const SPEC = 'SPEC.md';

// Only pages in the navigation tree are published on the site; SPEC.md and internal docs stay on GitHub.
const isSitePage = (rel) => knownSlugs.has(rel);

// Rewrite repo-relative links to site routes. Every link is first resolved as a URL
// against its source file's GitHub address (sources live at different depths:
// docs/*.md vs the root SPEC.md), then its path, percent-decoded, is mapped:
//   a group-map source        → the published Fumadocs slug (docs/README.md → /)
//   spec/cotal.schema.json    → the published /cotal.schema.json
//   assets/*                  → /assets/* (copied into public/ below)
//   anything else in the repo → GitHub
// A query or fragment is kept. Absolute URLs and same-page #anchors pass through. A link
// to an unpublished site page or to a missing repo path throws — no silent drift.
// Seeded with images used by the hand-authored landing page (index.mdx), which
// doesn't pass through this rewriter.
const assetRefs = new Set([
  'assets/cotal-demo.webp',
  ...[...connectorIcons.values()].map(src => src.slice(1)),
  ...[...brandIcons.values()].map(({ src }) => src.slice(1)),
]);

function rewriteTarget(target, rel) {
  const url = new URL(target, `${GITHUB_BLOB}/${rel}`);
  const path = decodeURIComponent(url.pathname);
  if (!path.startsWith(blobPath)) throw new Error(`link escapes the repo: ${target}`);
  const repoPath = path.slice(blobPath.length);
  // Taken from the destination itself: URL getters drop an empty `?` or `#`.
  const suffix = target.slice(target.search(/[?#]|$/));
  if (repoPath === 'spec/cotal.schema.json') return `/cotal.schema.json${suffix}`;
  if (repoPath.startsWith('assets/')) {
    assetRefs.add(repoPath);
    return url.href.slice(GITHUB_BLOB.length);
  }
  if (repoPath === 'docs/README.md') return `/${suffix}`;
  if (repoPath === SPEC && url.hash) {
    fragmentLinks.push([rel, repoPath, url.hash]);
    return specAddress(url.hash, rel);
  }
  if (knownSlugs.has(repoPath)) {
    if (url.hash) fragmentLinks.push([rel, repoPath, url.hash]);
    return `/${knownSlugs.get(repoPath)}/${suffix}`;
  }
  if (isSitePage(repoPath)) {
    if (referenceSources.has(rel)) return url.href;
    throw new Error(`link to unpublished doc: ${target}`);
  }
  if (!existsSync(join(repoRoot, repoPath))) throw new Error(`link to missing file: ${target}`);
  // Anything else in the repo (design notes, sources, examples, extension READMEs) → GitHub.
  return url.href;
}

// Absolute URLs, site-root paths and same-page anchors already resolve on the site.
const isRepoRelative = (target) =>
  !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('/') && !target.startsWith('#');

// The attributes through which an HTML or JSX tag names a URL. A srcset lists candidates, each a
// URL (a run of non-whitespace, less the commas that end it) and descriptors up to the next comma.
const URL_ATTRS = new Set(['href', 'src', 'srcset', 'poster']);
const SRCSET_CANDIDATE = /([\t\n\f\r ,]*)([^\t\n\f\r ]+)(?<!,)([^,]*)/g;

// The URL parser's first steps: it drops leading and trailing C0 controls and spaces and every
// tab and newline, so a value is classified by the URL the browser resolves.
const urlInput = (value) => value.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '').replace(/[\t\n\r]/g, '');

function rewriteAttr(name, value, rel) {
  const rewrite = (url) => {
    const target = urlInput(url);
    if (name === 'href' && target.startsWith('#')) fragmentLinks.push([rel, rel, target]);
    return isRepoRelative(target) ? rewriteTarget(target, rel) : url;
  };
  if (name !== 'srcset') return rewrite(value);
  return value.replace(SRCSET_CANDIDATE, (_, lead, url, descriptors) => lead + rewrite(url) + descriptors);
}

// Character references for the markup characters, so the value parses back the same inside either quote.
const escapeAttr = (value) => value.replace(/[&"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Raw HTML is parsed as the browser parses it, so a URL attribute is read decoded, as the browser
// resolves it. One that changes is written back whole and double-quoted.
function* htmlEdits(node, offset, rel) {
  for (const { prefix, name, value } of node.attrs ?? []) {
    const next = URL_ATTRS.has(name) ? rewriteAttr(name, value, rel) : value;
    if (next === value) continue;
    const source = prefix ? `${prefix}:${name}` : name;
    const { startOffset, endOffset } = node.sourceCodeLocation.attrs[source];
    yield [offset + startOffset, offset + endOffset, `${source}="${escapeAttr(next)}"`];
  }
  // A template holds its children in a separate content fragment, which the page ships too.
  for (const child of (node.content ?? node).childNodes ?? []) yield* htmlEdits(child, offset, rel);
}

// The page is parsed as the site renders it (micromark with the page's syntax extensions), so
// only real link and definition destinations and the URL attributes of HTML and JSX tags are
// rewritten: code and MDX JavaScript keep their text, and titled, angle-bracket and
// reference-style links are all seen. A destination is read as the site reads it, from the
// parser's text, where a NUL is already U+FFFD: its backslash escapes and character references
// are decoded and the result is percent-encoded as the renderer encodes it, so URL parsing
// neither strips whitespace nor reads a backslash as a path separator. The rewritten one is
// escaped so it parses back to the same address. A page cut from a longer document passes
// `elsewhere`, which gives the address of an anchor that another of its pages carries.
function rewriteLinks(md, rel, extensions, elsewhere) {
  // micromark skips one leading BOM and counts offsets from after it, so none may remain.
  md = md.replace(/^\uFEFF+/, '');
  const events = postprocess(parse({ extensions }).document().write(preprocess()(md, undefined, true)));
  // A blockquote opens each line of the HTML in it with a `>` the browser never sees.
  const html = md.split('');
  for (const [kind, { type, start, end }] of events)
    if (kind === 'enter' && type === 'blockQuotePrefix') html.fill(' ', start.offset, end.offset);
  // Keyed by where each starts: parse5 rebuilds a misnested formatting element as a copy that
  // carries the same source attributes, and a source attribute is rewritten once.
  const edits = new Map();
  let attr;
  for (const [kind, token, context] of events) {
    const { type, start, end } = token;
    if (kind !== 'enter') continue;
    if (type === 'resourceDestinationString' || type === 'definitionDestinationString') {
      const target = normalizeUri(decodeString(context.sliceSerialize(token)));
      if (target.startsWith('#')) {
        fragmentLinks.push([rel, rel, target]);
        const moved = elsewhere?.(target);
        if (moved) edits.set(start.offset, [end.offset, moved]);
      }
      if (!isRepoRelative(target)) continue;
      edits.set(start.offset, [end.offset, rewriteTarget(target, rel).replace(/[&()]/g, '\\$&')]);
    } else if (type === 'htmlFlow' || type === 'htmlText') {
      const fragment = parseFragment(html.slice(start.offset, end.offset).join(''), { sourceCodeLocationInfo: true });
      for (const [from, to, text] of htmlEdits(fragment, start.offset, rel)) edits.set(from, [to, text]);
    } else if (type === 'mdxJsxFlowTagAttributeNamePrimary' || type === 'mdxJsxTextTagAttributeNamePrimary') {
      attr = context.sliceSerialize(token).toLowerCase();
    } else if (type === 'mdxJsxFlowTagAttributeValueLiteralValue' || type === 'mdxJsxTextTagAttributeValueLiteralValue') {
      // JSX decodes character references but has no backslash escapes, so no backslash may start one.
      const value = decodeString(context.sliceSerialize(token).replace(/\\/g, '\\\\'));
      const next = URL_ATTRS.has(attr) ? rewriteAttr(attr, value, rel) : value;
      if (next !== value) edits.set(start.offset, [end.offset, escapeAttr(next)]);
    }
  }
  let out = '';
  let at = 0;
  for (const [from, [to, text]] of [...edits].sort(([a], [b]) => a - b)) {
    out += md.slice(at, from) + text;
    at = to;
  }
  return out + md.slice(at);
}

// The index also links design notes (docs/design/) and spec/ references, which stay on
// GitHub, so only its links to SPEC.md and top-level docs pages must match the group map.
// Readers follow the links of the rendered index on GitHub, and a hand-written reading of
// its Markdown or HTML misses spellings a browser follows, so the index is rendered, parsed
// as HTML, and each link resolved as a URL against the index's GitHub address. GitHub serves
// a percent-encoded path as the same file, so paths are compared decoded. A link back to the
// index itself, such as one to a heading, names no page.
const indexUrl = new URL(`${GITHUB_BLOB}/docs/README.md`);
const indexed = new Set();
const visit = (node) => {
  node.childNodes?.forEach(visit);
  const href = (node.nodeName === 'a' || node.nodeName === 'area') && node.attrs.find((attr) => attr.name === 'href');
  if (!href) return;
  const url = new URL(href.value, indexUrl);
  if (url.origin !== indexUrl.origin) return;
  const path = decodeURIComponent(url.pathname);
  if (!path.startsWith(blobPath) || path === indexUrl.pathname) return;
  const rel = path.slice(blobPath.length);
  if (isSitePage(rel)) indexed.add(rel);
};
visit(parseHtml(marked.parse(readFileSync(join(repoRoot, 'docs', 'README.md'), 'utf8'))));
for (const rel of indexed) if (!sources.includes(rel)) throw new Error(`indexed but not in the group map: ${rel}`);
for (const rel of sources) if (!indexed.has(rel)) throw new Error(`in the group map but not indexed: ${rel}`);

for (const reference of httpReferences) assertReferenceCurrent(reference);

const documents = new Map(await Promise.all(sources.map(async rel =>
  [rel, await readDocument(join(repoRoot, rel))],
)));

mkdirSync(outDir, { recursive: true });
for (const section of ['docs', 'api-reference', 'api']) rmSync(join(outDir, section), { recursive: true, force: true });
mkdirSync(genDir, { recursive: true });

// Publish the machine-readable schema at its canonical URL (/cotal.schema.json).
mkdirSync(pubDir, { recursive: true });
copyFileSync(join(repoRoot, 'spec', 'cotal.schema.json'), join(pubDir, 'cotal.schema.json'));

// Publish the installer at /install.sh, which is what get.cotal.ai serves. The repo root
// copy is canonical and the only one to edit; this copy exists so the deployed script can
// never drift from the one people audit on GitHub.
copyFileSync(join(repoRoot, 'install.sh'), join(pubDir, 'install.sh'));

// An agent reads a page in one piece and drops what does not fit, and the specification is many
// times that long. It is published one section per page (split-spec.mjs), and /docs/spec/ lists
// the pages. A link to one of its anchors goes to the page that carries the heading.
const specUrl = slug => `/docs/spec-${slug}/`;
const spec = splitDocument(documents.get(SPEC).content, { href: specUrl });
const specHome = new Map();
for (const page of spec.pages) {
  if (page.content.length > BUDGET) throw new Error(`specification page is over ${BUDGET} characters and has no place to cut: ${page.title}`);
  const heading = page.heading && `## ${page.heading}\n`;
  const [own] = heading ? anchorsOf({ content: heading, markdown: heading }) : [];
  if (own && !specHome.has(own)) specHome.set(own, specUrl(page.slug));
  for (const id of anchorsOf({ content: page.content, markdown: page.content })) {
    if (!specHome.has(id)) specHome.set(id, `${specUrl(page.slug)}#${id}`);
  }
}
function specAddress(hash, rel) {
  const address = specHome.get(decodeURIComponent(hash.slice(1)));
  if (!address) throw new Error(`${rel}: link to ${SPEC}${hash}, an anchor no specification page carries`);
  return address;
}
const firstParagraph = content => {
  const paragraph = marked.lexer(content).find(token => token.type === 'paragraph');
  return paragraph ? textOf(parseFragment(marked.parseInline(paragraph.text))).replace(/\s+/g, ' ').trim() : undefined;
};
function specPublications(whole) {
  const { title, kind } = whole.document.metadata;
  const publication = (slug, url, metadata, content) => ({
    rel: SPEC, slug,
    document: { format: 'md', metadata: { ...metadata, kind }, content, markdown: `# ${metadata.title}\n\n${content}` },
    elsewhere: hash => { const address = specAddress(hash, SPEC); return address.startsWith(`${url}#`) ? undefined : address; },
  });
  const description = 'The normative Cotal wire contract, published one section per page.';
  const index = `${description} The complete text in one file is [SPEC.md](${GITHUB_BLOB}/${SPEC}).\n\n${spec.index}`;
  return [
    publication(whole.slug, `/docs/${whole.slug}/`, { title, description }, index),
    ...spec.pages.map(page => publication(`spec-${page.slug}`, specUrl(page.slug), { title: page.title, description: firstParagraph(page.content) }, page.content)),
  ];
}
const published = [...documents].filter(([rel]) => !referenceSources.has(rel)).flatMap(([rel, document]) => {
  const whole = { rel, slug: slugFor(basename(rel).replace(/\.mdx?$/, '')), document };
  return rel === SPEC ? specPublications(whole) : [whole];
});
if (new Set(published.map(({ rel, slug }) => `${sectionFor(rel)}/${slug}`)).size !== published.length) throw new Error('duplicate published page URL');

for (const { rel, slug, document, elsewhere } of published) {
  const extensions = document.format === 'mdx' ? [mdxjs(), gfm()] : [gfm()];
  const body = rewriteLinks(document.content, rel, extensions, elsewhere);
  const section = sectionFor(rel);
  const metadata = { ...document.metadata, icon: slug };
  const frontmatter = ['---', ...Object.entries(metadata)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`), '---', ''].join('\n');
  mkdirSync(join(outDir, section), { recursive: true });
  writeFileSync(join(outDir, section, `${slug}.${document.format}`), frontmatter + body);
}

// Copy every image the pages reference into public/. copyFileSync throws on a
// missing source, so a dead image link fails the sync instead of 404ing live.
for (const rel of assetRefs) {
  const dest = join(pubDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(repoRoot, rel), dest);
}

// Publish the Agent Skills discovery index (/.well-known/agent-skills/index.json,
// Agent Skills Discovery RFC v0.2.0): one entry per committed SKILL.md, digested
// here so the hash can never drift from the artifact. public/ is copied into
// dist verbatim, so the source digest is the served digest.
const skillsDir = join(pubDir, '.well-known', 'agent-skills');

// Cotal's authored skills have ONE source of truth: implementations/cli/cotal-skills/skills (the same
// files ship in the CLI package for the Claude Code plugin and drop into ~/.agents/skills). Generate
// the served copies from it so there is no committed twin to drift. This discovery index is a forward
// bet (the Cloudflare .well-known/agent-skills RFC is still Draft and no shipping harness consumes it
// yet), which is why the working cross-vendor path is the .agents/skills drop, not this.
const canonicalSkillsDir = join(repoRoot, 'implementations', 'cli', 'cotal-skills', 'skills');
const canonicalSkillNames = new Set(
  readdirSync(canonicalSkillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name),
);
// Skills authored directly here (no canonical twin) that must never be treated as generated/removable.
const committedSkills = new Set(['cotal-setup']);
// Reconcile FIRST (central removal): drop any previously-generated skill dir that is no longer canonical,
// so a removed/renamed Cotal skill stops being served and re-indexed. Never touch committed skills.
for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
  if (!entry.isDirectory() || committedSkills.has(entry.name) || canonicalSkillNames.has(entry.name)) continue;
  rmSync(join(skillsDir, entry.name), { recursive: true, force: true });
}
// Then generate the current canonical set. copyFileSync throws on a missing canonical SKILL.md, failing
// the sync loudly.
for (const name of canonicalSkillNames) {
  const dest = join(skillsDir, name, 'SKILL.md');
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(join(canonicalSkillsDir, name, 'SKILL.md'), dest);
}

const skills = [];
for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
  if (!entry.isDirectory()) continue;
  const file = join(skillsDir, entry.name, 'SKILL.md'); // missing SKILL.md fails the sync
  const raw = readFileSync(file);
  let description;
  try {
    description = frontmatter(raw.toString('utf8')).data?.description;
  } catch (cause) {
    throw new Error(`invalid skill frontmatter in ${file}`, { cause });
  }
  if (typeof description !== 'string' || !description.trim()) throw new Error(`non-empty description string required in frontmatter of ${file}`);
  skills.push({
    name: entry.name,
    type: 'skill-md',
    description,
    url: `/.well-known/agent-skills/${entry.name}/SKILL.md`,
    digest: `sha256:${createHash('sha256').update(raw).digest('hex')}`,
  });
}
writeFileSync(
  join(skillsDir, 'index.json'),
  JSON.stringify(
    { $schema: 'https://schemas.agentskills.io/discovery/0.2.0/schema.json', skills },
    null,
    2,
  ) + '\n',
);

console.log(
  `sync-docs: wrote ${published.length + referenceSources.size} pages + cotal.schema.json + ${assetRefs.size} images + ${skills.length} skills`,
);


function textOf(node) { return node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(textOf).join(''); }
function anchorsOf(document) {
  const label = text => textOf(parseFragment(marked.parseInline(text))).replace(/\s+/g, ' ').trim();
  const explicit = new Map();
  let fence;
  for (const line of document.content.split('\n')) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = { char: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.char && marker[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^#{2,6}\s+(.+?)\s+\[#([^\]]+)\]\s*$/.exec(line);
    if (!heading) continue;
    const key = label(heading[1]);
    const ids = explicit.get(key) ?? [];
    ids.push(heading[2]);
    explicit.set(key, ids);
  }
  const ids = new Set();
  const seen = new Map();
  const walk = tokens => {
    for (const token of tokens ?? []) {
      if (token.type === 'heading' && token.depth !== 1) {
        const text = label(token.text.replace(/\s+\[#[^\]]+\]\s*$/, ""));
        const native = explicit.get(text)?.shift();
        if (native) ids.add(native);
        else {
          const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc}\- ]/gu, '').replace(/ /g, '-');
          const n = seen.get(base) ?? 0;
          seen.set(base, n + 1);
          ids.add(n ? `${base}-${n}` : base);
        }
      }
      walk(token.tokens);
      walk(token.items);
    }
  };
  walk(marked.lexer(document.markdown));
  for (const [, id] of document.content.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) ids.add(id);
  return ids;
}
const anchors = new Map([...documents].map(([rel, document]) => [rel, anchorsOf(document)]));

// The manifest drives static exports, navigation and legacy redirects.
for (const section of ['docs', 'api-reference', 'api']) {
  rmSync(join(pubDir, section), { recursive: true, force: true });
}
// TypeDoc writes the TypeScript reference from the published packages' sources; the site serves
// it unchanged, with its own navigation and search.
const typedocDir = join(here, '..', 'typedoc');
if (existsSync(join(typedocDir, 'index.html'))) {
  cpSync(typedocDir, join(pubDir, 'api', 'typescript'), { recursive: true });
}
const http = publishHttpReferences({
  outDir, pubDir, genDir, documents,
  rewriteMarkdown: (markdown, rel) => rewriteLinks(markdown, rel, [gfm()]),
});
const pages = published.map(({ rel, slug, document, elsewhere }) => (
  { slug, title: document.metadata.title, section: sectionFor(rel), url: `/${sectionFor(rel)}/${slug}/`,
    markdown: rewriteLinks(document.markdown, rel, [gfm()], elsewhere) }
));
pages.push(...http.pages);
const agents = await readDocument(join(here, '../src/content/docs/docs-for-agents.mdx'));
const routeAgentLinks = text => text.replace(/\/([a-z-]+)(\/|\.md)/g, (match, slug, end) => {
  const page = pages.find(p => p.slug === slug);
  return page ? page.url.slice(0, -1) + end : match;
});
const agentsFrontmatter = ['---', ...Object.entries({ ...agents.metadata, icon: 'docs-for-agents' })
  .map(([key, value]) => `${key}: ${JSON.stringify(value)}`), '---', ''].join('\n');
writeFileSync(join(outDir, 'docs/docs-for-agents.mdx'), agentsFrontmatter + routeAgentLinks(agents.content));
pages.push({ slug: 'docs-for-agents', title: agents.metadata.title, section: 'docs', url: '/docs/docs-for-agents/', markdown: routeAgentLinks(agents.markdown) });
const publishedNavigation = navigation.map(section => {
  const specNode = node => node.kind === 'page'
    ? { kind: 'page', url: specUrl(node.slug) }
    : { kind: 'group', title: node.title, children: node.children.map(specNode) };
  const convert = node => node.kind === 'group'
    ? [{ kind: 'group', title: node.title, children: node.children.flatMap(convert) }]
    : [{ kind: 'page', url: `/${knownSlugs.get(node.source)}/` },
      ...(node.source === SPEC ? [{ kind: 'group', title: 'Sections', children: spec.navigation.map(specNode) }] : [])];
  const children = section.children.flatMap(convert);
  if (section.section === 'api-reference') children.push(...http.navigation);
  if (section.section === 'docs') children.push({ kind: 'group', title: 'For agents', children: [{ kind: 'page', url: '/docs/docs-for-agents/' }] });
  const order = pages.filter(page => page.section === section.section).map(page => page.slug);
  mkdirSync(join(outDir, section.section), { recursive: true });
  writeFileSync(join(outDir, section.section, 'meta.json'), JSON.stringify({ title: section.title, root: true, pages: order }, null, 2));
  return { section: section.section, title: section.title, children };
});
writeFileSync(join(genDir, 'navigation.mjs'), `// @ts-check\n/** @type {import('../lib/navigation').NavigationSection[]} */\nexport const navigation = ${JSON.stringify(publishedNavigation, null, 2)};\n`);
writeFileSync(join(genDir, 'pages.json'), JSON.stringify(pages, null, 2));
writeFileSync(join(genDir, 'routes.json'), JSON.stringify(pages.map(({slug,url}) => ({slug,url}))));
// Search index for the docs MCP server (functions/mcp.ts): per page its title,
// headings and plain text, code blocks dropped, capped so the function bundle
// stays small. The full markdown is read from the page's .md twin on demand.
const plainText = md => md.replace(/```[\s\S]*?```/g, ' ').replace(/<[^>]+>/g, ' ').replace(/[#>*`_|]/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();
writeFileSync(join(genDir, 'search-index.json'), JSON.stringify(pages.map(page => ({
  slug: page.slug, title: page.title, section: page.section, url: page.url,
  headings: [...page.markdown.matchAll(/^#{2,3} (.+)$/gm)].map(match => match[1].trim()).slice(0, 40),
  text: plainText(page.markdown).slice(0, 4000),
}))));
const redirects = [
  '/ /docs/what-is-cotal/ 301',
  '/docs /docs/what-is-cotal/ 301',
  '/docs/ /docs/what-is-cotal/ 301',
  '/api-reference /api-reference/overview/ 301',
  '/api-reference/ /api-reference/overview/ 301',
  '/agent-frameworks /docs/connect-more-apps/ 301',
  '/agent-frameworks/ /docs/connect-more-apps/ 301',
  '/agent-frameworks.md /docs/connect-more-apps.md 301',
];
const legacyDocRedirects = [
  ['using-cotal', '/docs/what-is-cotal'],
  ['examples', '/docs/examples'],
  ['connectors', '/docs/connect-apps'],
  ['connect-hermes', '/docs/connect-hermes'],
  ['connect-jcode', '/docs/connect-jcode'],
  ['connect-pi', '/docs/connect-pi'],
  ['connect-mcp', '/docs/connect-mcp'],
  ['acp-clients', '/docs/acp-clients'],
  ['setup', '/docs/setup'],
  ['run-a-mesh', '/docs/run-a-mesh'],
  ['register-a-mesh', '/docs/register-a-mesh'],
  ['console', '/docs/console'],
  ['web-dashboard', '/docs/web-dashboard'],
  ['deploy', '/docs/deploy'],
  ['supervise-processes', '/docs/supervise-processes'],
  ['remote-supervision', '/docs/remote-supervision'],
  ['backup-a-mesh', '/docs/backup-a-mesh'],
  ['recover-a-mesh', '/docs/recover-a-mesh'],
  ['upgrade-cotal', '/docs/upgrade-cotal'],
  ['spaces', '/docs/spaces-and-teams'],
  ['identity-and-auth', '/docs/security'],
  ['control-surface', '/docs/control-surface'],
  ['transport', '/docs/transport'],
  ['presence-and-delivery', '/docs/presence-and-delivery'],
  ['delivery-daemon', '/docs/delivery-daemon'],
  ['artifacts', '/docs/artifacts'],
];
const legacyApiRedirects = [
  ['api-reference', '/api-reference/overview'],
  ['cli-usage', '/api-reference/cli-usage'],
  ['cli-installation', '/api-reference/cli-installation'],
  ['cli-selection', '/api-reference/cli-selection'],
  ['cli-shutdown', '/api-reference/cli-shutdown'],
  ['cli-backups', '/api-reference/cli-backups'],
  ['cli-agent-control', '/api-reference/cli-agent-control'],
  ['cli-agent-views', '/api-reference/cli-agent-views'],
  ['cli-services', '/api-reference/cli-services'],
  ['cli-processes', '/api-reference/cli-processes'],
  ['cli-maintenance', '/api-reference/cli-maintenance'],
  ['cli-integrations', '/api-reference/cli-integrations'],
  ['cli-observation', '/api-reference/cli-observation'],
  ['mesh-view', '/api-reference/mesh-view'],
  ['lang-card', '/api-reference/lang-card'],
  ['glossary', '/api-reference/glossary'],
  ['embedding', '/api-reference/embedding'],
  ['build-a-client', '/docs/build-a-client'],
  ['authoring-a-connector', '/docs/authoring-a-connector'],
  ['embedding-exports', '/docs/embedding-exports'],
  ['embedding-endpoints', '/docs/embedding-endpoints'],
  ['embedding-remote-clients', '/docs/embedding-remote-clients'],
  ['embedding-daemons', '/docs/embedding-daemons'],
  ['embedding-provisioning', '/docs/embedding-provisioning'],
  ['embedding-schema-inspection', '/docs/embedding-schema-inspection'],
  ['embedding-service-authority', '/docs/embedding-service-authority'],
  ['embedding-service-custody', '/docs/embedding-service-custody'],
  ['embedding-service-host', '/docs/embedding-service-host'],
  ['embedding-service-access', '/docs/embedding-service-access'],
  ['embedding-service-callers', '/docs/embedding-service-callers'],
  ['embedding-manager', '/docs/embedding-manager'],
  ['embedding-delegated-seats', '/docs/embedding-delegated-seats'],
  ['connector-runtime-reference', '/docs/connector-runtime-reference'],
  ['claude-connector-reference', '/docs/claude-connector-reference'],
  ['opencode-connector-reference', '/docs/opencode-connector-reference'],
  ['codex-connector-reference', '/docs/codex-connector-reference'],
  ['hermes-connector-reference', '/docs/hermes-connector-reference'],
  ['jcode-connector-reference', '/docs/jcode-connector-reference'],
  ['pi-connector-reference', '/docs/pi-connector-reference'],
  ['delivery-service-reference', '/docs/delivery-service-reference'],
  ['identity-authority', '/docs/identity-authority'],
  ['identity-user-auth', '/docs/identity-user-auth'],
  ['identity-service-auth', '/docs/identity-service-auth'],
  ['security-boundaries', '/docs/security-boundaries'],
  ['control-discovery', '/docs/control-discovery'],
  ['control-lifecycle', '/docs/control-lifecycle'],
  ['workflow-operations', '/docs/workflow-operations'],
  ['workflow-runtime', '/docs/workflow-runtime'],
  ['workflow-effects', '/docs/workflow-effects'],
];
for (const page of pages.filter(page => page.section !== 'api' && page.slug !== 'api-reference')) redirects.push(`/${page.slug} ${page.url} 301`, `/${page.slug}/ ${page.url} 301`, `/${page.slug}.md ${page.url.slice(0, -1)}.md 301`);
redirects.push('/api-reference.md /api-reference/overview.md 301');
for (const reference of httpReferences) redirects.push(`/${reference.docSlug} /${reference.base}/ 301`, `/${reference.docSlug}/ /${reference.base}/ 301`);
// A removed page's old addresses keep working wherever the previous site served it: at the root and
// under either section, as HTML with or without the trailing slash and as its Markdown twin. An
// address that is a published page now is left to that page.
const publishedPaths = new Set(pages.flatMap(page => [page.url, page.url.slice(0, -1), `${page.url.slice(0, -1)}.md`]));
for (const [oldSlug, targetBase] of [...legacyDocRedirects, ...legacyApiRedirects]) {
  for (const prefix of ['', '/docs', '/api-reference']) {
    const from = `${prefix}/${oldSlug}`;
    for (const [source, target] of [[from, `${targetBase}/`], [`${from}/`, `${targetBase}/`], [`${from}.md`, `${targetBase}.md`]]) {
      if (!publishedPaths.has(source)) redirects.push(`${source} ${target} 301`);
    }
  }
}
const redirectTargets = new Map();
for (const rule of redirects) {
  const [source, target] = rule.split(' ');
  if (publishedPaths.has(source)) throw new Error(`redirect shadows a published page: ${rule}`);
  if (redirectTargets.has(source) && redirectTargets.get(source) !== target) throw new Error(`conflicting redirects for ${source}: ${redirectTargets.get(source)} and ${target}`);
  redirectTargets.set(source, target);
}
writeFileSync(join(pubDir, '_redirects'), [...redirectTargets].map(([source, target]) => `${source} ${target} 301`).join('\n') + '\n');
for (const page of pages) {
  const file = join(pubDir, page.url.slice(1, -1) + '.md');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, page.markdown);
}
const origin = 'https://docs.cotal.ai';
const taskRoutes = [
  ['getting-started', 'Sign in to Cotal Cloud, connect your computer, and launch your first agent.'],
  ['spaces-and-teams', 'Create spaces, invite teammates, and manage space settings.'],
  ['headless-cli', 'Connect a computer or server to Cotal Cloud from its terminal.'],
  ['connect-apps', 'Connect Claude, ChatGPT, Codex, OpenCode, MCP, or ACP apps.'],
  ['connect-other-chat-apps', 'Add Cotal Cloud to any other chat app that can use a remote MCP server.'],
  ['integrations', 'Connect GitHub and Linear to your space.'],
  ['endpoints', 'Approve service endpoints, manage callers, and call live commands.'],
  ['workflows', 'Run durable multi-step workflows with pause checkpoints and recovery.'],
  ['self-hosted-mesh', 'Run a local or self-hosted CLI mesh without Cotal Cloud.'],
  ['define-a-team', 'Declare agents and channels in a cotal.yaml team manifest.'],
  ['watch-a-mesh', 'Observe activity through the console, event stream, or browser dashboard.'],
  ['security', 'Understand space isolation, permissions, and approvals.'],
  ['cli', 'Look up Cotal CLI commands, flags, structured output, and exit codes.'],
  ['mcp-tools', 'Look up every cotal_* agent tool, its arguments, and its effects.'],
].map(([slug, description]) => {
  const page = pages.find(page => page.slug === slug);
  if (!page) throw new Error(`task route names an unpublished page: ${slug}`);
  return `- [${page.title}](${origin}${page.url.slice(0, -1)}.md): ${description}`;
});
const taskRouting = '## Route by task\n\n' +
  '- [Agent setup prompt](https://docs.cotal.ai/prompt.md): Connect to Cotal Cloud or set up a local mesh, whichever the person wants.\n' +
  taskRoutes.join('\n') + '\n\n## All pages\n\n';
writeFileSync(join(pubDir, 'llms.txt'), '# Cotal\n\nA standard wire interface for agents over NATS + JetStream. The normative wire specification wins where other pages disagree. Roadmap content is not shipped behavior.\n\n- [All documentation](https://docs.cotal.ai/llms-full.txt)\n- [Compact documentation](https://docs.cotal.ai/llms-small.txt)\n- [Agent setup prompt](https://docs.cotal.ai/prompt.md)\n- [Message schema](https://docs.cotal.ai/cotal.schema.json)\n- [TypeScript reference](https://docs.cotal.ai/api/typescript/)\n\n' + httpReferences.map(reference => `- [${reference.label} OpenAPI](${origin}/${reference.specFile})`).join('\n') + '\n\n' + taskRouting + pages.map(p => `- [${p.title}](${origin}${p.url.slice(0, -1)}.md)`).join('\n') + '\n');
for (const [name, subset] of [['full', pages], ['small', pages.filter(p => !['release', 'setup-internals', 'roadmap'].includes(p.slug))]]) {
  writeFileSync(join(pubDir, `llms-${name}.txt`), subset.map(p => `Source: ${origin}${p.url}\n\n${p.markdown}`).join('\n\n'));
}
writeFileSync(join(pubDir, 'sitemap.xml'), '<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + pages.map(p => `<url><loc>${origin}${p.url}</loc></url>`).join('') + '</urlset>');
writeFileSync(join(pubDir, 'sitemap-index.xml'), '<?xml version="1.0" encoding="UTF-8"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>https://docs.cotal.ai/sitemap.xml</loc></sitemap></sitemapindex>');

const missingFragments = fragmentLinks.filter(([, target, hash]) => !anchors.get(target)?.has(decodeURIComponent(hash.slice(1))));
if (missingFragments.length) throw new Error(`link to a missing anchor:\n${missingFragments.map(([from, target, hash]) => `  ${from}: ${target === from ? '' : target}${hash}`).join('\n')}`);
