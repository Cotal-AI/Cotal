# Cotal docs site

Next.js and Fumadocs render the authored Markdown and MDX in `/docs` and `/SPEC.md`.
Edit those sources rather than the generated collection under `website/content/`.
The sync script publishes navigation, links, Markdown downloads, redirects, and
agent discovery files. `@cotal-ai/docs-content` provides the same complete Markdown
to this site and the release bundle served by `cotal_docs`.

## Develop

Requires Node.js 22 or later. The site publishes the TypeScript reference, which
TypeDoc generates from the package sources: run `pnpm install` and `pnpm gen:tsdocs`
at the repository root before the site commands.

```sh
cd website
npm ci
npm run dev
npm run typecheck
npm run build
npm run preview
# In another terminal while preview runs:
npm run check:runtime
```

Run the content-generating commands sequentially. The build exports static HTML
to `dist/`. Search runs in the browser against a build-time index.
There is no Next.js server in production.

## Navigation

The site uses the standard Fumadocs Docs layout with the Neutral theme and
Cotal gold accents. Sidebar page links each occupy their own row. Desktop
section tabs sit above the page; mobile uses the section dropdown.

Docs live at `/docs/<page>/`; API Reference lives at `/api-reference/<page>/`.
The TypeScript reference at `/api/typescript/` keeps TypeDoc's own navigation and search.
The root opens What is Cotal through a Pages redirect. Old page and Markdown
URLs redirect to their new section. The legacy `/api-reference/` URL retains its
Integration interfaces document and heading bookmarks; the API tab opens the overview.
Changelog will be added later.

The navigation tree in `scripts/sync-docs.mjs` controls publication and order.
Its published page set must match `docs/README.md`. Guides and Concepts contain
collapsible subsections. A page has one navigation home, and its subsection does
not change its URL.

Start here uses direct MDX with explicit Fumadocs Cards, Steps, and Callout
components. Titles, descriptions, classification, and audience live in frontmatter.
Tutorial headings declare their existing IDs so incoming fragment links still work.
What is Cotal includes a setup card that copies the prompt when activated.
Quickstart keeps the native Fumadocs code-block copy control. Both use the same
plain-text prompt as the Markdown exports. Every documentation page also offers
a native Copy page button that copies its complete Markdown download. Its adjacent
Open menu links to Markdown and AI applications using the public page URL.

Reviewed pages use direct MDX. Project pages await their writing pass.
The normative specification remains Markdown, and the MCP catalog is generated MDX.

## Specification pages

`/SPEC.md` stays one file. An agent reads a page in one piece and drops what does not
fit, so the sync publishes it as one page per section (`scripts/split-spec.mjs`):

- Each `##` section is a page at `/docs/spec-<heading>/`. A note in brackets at the end of
  a heading, such as a version, is left out of the address.
- A section over 90,000 characters publishes its `###` sections as pages of their own. Its
  own page keeps the opening text and lists them.
- A page that is still over the limit continues on numbered parts, cut between blocks.
- `/docs/spec/` lists every page. Text above the first `##` heading appears there.

Headings keep their text, so links keep working: a link to `SPEC.md#anchor` from any page
goes to the section page that carries the heading. Renaming a heading changes its page
address, as it already changes its anchor.

The shared build package converts supported components to complete Markdown.
Card links and descriptions, all tab alternatives, warnings, and code remain in
the downloads. Unknown components and executable expressions fail the export.
See [`tools/docs-content/README.md`](../tools/docs-content/README.md) for the authoring contract.

The website installs its own copy of the shared package through a local file
dependency. `install-links=true` in `.npmrc` makes that copy resolve dependencies
inside the website installation. The connector build uses the root pnpm workspace
and does not need Next.js or the website's dependencies.

## Agent endpoints

The build preserves `/llms.txt`, `/llms-full.txt`, `/llms-small.txt`, `/prompt.md`,
`/cotal.schema.json`, `/install.sh`, and `/.well-known/agent-skills/`.
Each page advertises its `.md` twin in its HTML head. Pages middleware serves
that twin for `Accept: text/markdown` with an `x-markdown-tokens` estimate.
The root returns the documentation index for Markdown requests and discovery
Link headers. Installer hosts `get.cotal.ai` and `install.cotal.ai` serve the installer.

Skill descriptions come from YAML frontmatter parsed by Fumadocs, including quoted
and multiline strings. Sync refuses missing, blank, non-string or invalid descriptions.
The served `SKILL.md` bytes and their discovery digests remain unchanged.

## Deployment

Cloudflare Pages uses root directory `website`, build command `npm run build`,
output directory `dist`, and install command `npm ci`.
The workflow publishes production from `main` and a snapshot for each release. A pull
request gets a build check and the built site as the `docs-site` artifact, with no deployment.
`functions/` provides content negotiation. The Next.js development server does
not run Pages middleware or redirects; use a release snapshot for compatibility checks.

Build checks verify installer safety, skill digests, page exports, legacy redirects,
and local links and assets. The link check parses HTML and Markdown destinations,
including reference definitions and image candidates. Code samples remain literal text;
relative targets are refused regardless of their directory name.
Existing unresolved fragment links await page cleanup.
Verify a release snapshot before production cutover.

## HTTP references

Short reference overviews are authored in `src/content/api-overviews/`.
They describe connection details, authentication, and shared limits.
Complete Markdown exports still come from the implementation OpenAPI contracts.

The OpenAPI contracts live in their implementation packages. The reference registry
in `src/http-references.js` maps each contract to its website and Markdown URLs.
`npm run gen:api` generates canonical MDX, and sync checks that it remains current.

Operation pages use Fumadocs' native OpenAPI renderer for request examples and
expandable parameter, request and response schemas. Overviews link to operations
and retain a schema index. The complete HTTP contract is available in a collapsed
section on each operation page, preserving its previous heading links.

The native request playground is disabled. These listeners have local capabilities,
cookie checks or Origin restrictions that prevent calls from the docs website.
The site does not proxy requests or change service access rules.

Complete Markdown twins and portable OpenAPI downloads describe the same operations.
The canonical Markdown sources also reach offline `cotal_docs` without Next.js or
the OpenAPI renderer's browser dependencies.
