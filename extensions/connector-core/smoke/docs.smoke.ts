/**
 * Smoke for cotal_docs — pure (no broker, no network). Covers the version-exact bundle path:
 * the index, page reads (incl. the spec/schema aliases), search, the unknown-page error, and
 * the release-safety invariant that the bundled docs are stamped with the SHIPPED version.
 * The opt-in remote refresh is not exercised here (it touches the network). Run: `pnpm smoke:docs`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverDocuments } from "@cotal-ai/docs-content";
import { runDocs, searchDocs, renderDocsIndex, DOCS_VERSION } from "@cotal-ai/connector-core";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const originalFetch = globalThis.fetch;
let networkCalls = 0;
globalThis.fetch = async () => {
  networkCalls++;
  throw new Error("docs smoke runs offline");
};

// 1 — release safety: the bundle version equals the version we actually ship. A release can
// never hand agents docs stamped for a different version than the package they installed.
{
  const shipped = JSON.parse(readFileSync(join(repoRoot, "bin", "package.json"), "utf8")).version;
  assert.equal(DOCS_VERSION, shipped, `bundled docs v${DOCS_VERSION} != shipped v${shipped} — run pnpm gen:docsbundle`);
}
console.log("✓ 1 — the bundled docs are stamped with the shipped version");

// 2 — index: names the version, lists the normative sources, and offers real page slugs.
{
  const index = renderDocsIndex();
  assert.match(index, new RegExp(`Cotal v${DOCS_VERSION.replace(/\./g, "\\.")}`), "index states the version");
  assert.match(index, /`spec`/, "index points at the spec");
  assert.match(index, /`schema`/, "index points at the schema");
  assert.match(index, /`architecture`/, "index lists page slugs");

  const empty = await runDocs({});
  assert.equal(empty.isError, undefined);
  assert.equal(empty.text, index, "no-arg call returns the index");
}
console.log("✓ 2 — the index names the version and offers real page slugs");

// 3 — page reads: real markdown, with a bundled-source note; spec/schema aliases resolve.
{
  const arch = await runDocs({ page: "architecture" });
  assert.equal(arch.isError, undefined);
  assert.match(arch.text, new RegExp(`bundled v${DOCS_VERSION.replace(/\./g, "\\.")}`), "page notes the bundled source");
  assert.match(arch.text, /# How Cotal works/, "page carries its real body");

  const spec = await runDocs({ page: "spec" });
  assert.match(spec.text, /Cotal Wire Specification/, "spec alias returns SPEC.md");
  for (const reference of ["docs/cli.mdx", "docs/mcp-tools.mdx"]) {
    assert.ok(spec.text.includes(`](${reference})`), `the spec links to ${reference}`);
    assert.equal((await runDocs({ page: reference })).isError, undefined, `${reference} opens offline`);
  }

  const lang = await runDocs({ page: "lang" });
  assert.match(lang.text, /# Cotal Lang: the workflow language/, "lang alias returns spec/cotal-lang.md");
  const langAlt = await runDocs({ page: "cotal-lang.md" });
  assert.match(langAlt.text, /# Cotal Lang: the workflow language/, "cotal-lang alias resolves too");

  const schema = await runDocs({ page: "schema" });
  assert.match(schema.text, /"\$schema"|"\$id"|"properties"/, "schema alias returns JSON Schema");

  const quickstart = await runDocs({ page: "getting-started.md" });
  assert.equal(quickstart.isError, undefined);
  assert.match(quickstart.text, /# Quickstart/);
  assert.match(quickstart.text, /\[Invite your team\]\(spaces-and-teams\.mdx\)/, "Card title and URL reach the installed tool");
  assert.match(quickstart.text, /Create a shared space and invite teammates/, "Card children reach the installed tool");
  assert.doesNotMatch(quickstart.text, /<(?:Card|Cards|Step|Steps|Callout)\b|^import /m);

  const interfaces = await runDocs({ page: "api-reference" });
  for (const slug of ["auth-api", "auth-host-api", "dashboard-api", "manager-console-api", "feedback-intake-api"]) {
    assert.ok(interfaces.text.includes(`](${slug}.mdx)`), `${slug} remains a bundled HTTP reference link`);
    const reference = await runDocs({ page: `${slug}.mdx` });
    assert.equal(reference.isError, undefined, `${slug} resolves without the network`);
    assert.match(reference.text, /## Schemas/);
  }

  const agents = await runDocs({ page: "cli-agents" });
  assert.match(agents.text, /Codex ids are bare \(`gpt-6\.2-sol`, not `openai\/gpt-6\.2-sol`\)/);
  assert.match(agents.text, /OpenCode ids are `provider\/model`/);

  // Case-insensitive and tolerant of a trailing .md.
  const alt = await runDocs({ page: "Architecture.md" });
  assert.match(alt.text, /# How Cotal works/);
}
console.log("✓ 3 — page reads carry real markdown; spec/lang/schema aliases resolve");

// 4 — unknown page fails loud and lists what's available.
{
  const miss = await runDocs({ page: "does-not-exist" });
  assert.equal(miss.isError, true);
  assert.match(miss.text, /spec, lang, schema/, "error lists the available pages");
}
console.log("✓ 4 — an unknown page fails loud and lists what is available");

// 5 — BM25 section search: ranks the right page, returns section headings + full-page pointers.
{
  const res = await runDocs({ query: "channel permissions" });
  assert.equal(res.isError, undefined);
  assert.match(res.text, /matches for/);
  assert.match(res.text, /cotal_docs\(page: "/, "each hit points at the full page");

  const hits = searchDocs("channel permissions");
  assert.ok(hits.length > 0, "‘channel permissions’ matches at least one section");
  assert.equal(hits[0].slug, "channels-and-permissions", "the channels page ranks first");
  assert.ok(hits[0].heading.includes(" › ") || hits[0].heading.length > 0, "a hit carries a heading path");
  assert.ok(hits.every((h) => h.slug), "every hit names a page to fetch");

  // BM25's edge: an exact identifier retrieves the page that documents it.
  const ident = searchDocs("allowSubscribe");
  assert.ok(
    ident.some((h) => h.slug === "channels-and-permissions"),
    "exact identifier ‘allowSubscribe’ retrieves the channels page",
  );

  for (const wildcard of ["eng.>", "eng.*"]) {
    const literal = searchDocs(wildcard, Number.MAX_SAFE_INTEGER);
    assert.ok(literal[0]?.text.includes(wildcard), `leading result documents literal wildcard ${wildcard}`);
    const reference = literal.find((hit) => hit.slug === "channels-and-permissions" && hit.heading.endsWith(" › Channel naming"));
    const base = searchDocs("eng", Number.MAX_SAFE_INTEGER).find((hit) => hit.slug === reference?.slug && hit.heading === reference.heading);
    assert.ok(reference && base, `wildcard reference remains reachable for ${wildcard} and its base subject`);
    assert.ok(reference.score > base.score, `literal wildcard ${wildcard} increases its reference section score`);
  }

  // A wildcard with NO literal form anywhere — `$SYS.>` is written nowhere in the corpus — reaches
  // its sections only because the tokenizer strips the wildcard and searches the base subject.
  // That is the whole of the code claim here: without the base expansion this query retrieves
  // nothing at all, and what it retrieves must be `$SYS` prose rather than incidental noise.
  const sys = searchDocs("$SYS.>");
  assert.ok(sys.length > 0, "‘$SYS.>’ resolves to its base subject");
  assert.ok(sys.every((h) => /\$SYS/i.test(h.text)), "every ‘$SYS.>’ hit is a section that names $SYS");
  // WHICH of those sections wins is a fact about the corpus, not about this code. Until 2026-08-12
  // the spec was in the default five; then two doc pages gained $SYS operational prose and filled
  // the window, and this suite went red on a docs edit that broke nothing. The base expansion is
  // what makes the spec reachable, so that is what is asserted — reachable, not ranked. There is
  // no signal to rank it on: the corpus writes plain `$SYS` everywhere but one place, and a
  // namespace-prefix term was tried and rejected because every `mesh.` in the docs is the word
  // "mesh" ending a sentence, so it scores punctuation.
  //
  // UNWINDOWED, and the window it replaces was the same corpus fact in a smaller disguise. Asking
  // for the spec inside the first ten hits reads as reachability and is not: the spec sits at rank
  // six today, so the cell was carrying four slots of slack against one afternoon's corpus, and a
  // docs wave that added four higher-scoring $SYS sections would have reddened it exactly the way
  // the top-five version did. Worse, it let the limit argument be ignored: hardcoding the cut at
  // six left every cell green. So the claim is now the one the code is actually responsible for —
  // the base expansion makes the section REACHABLE — with no rank in it at all.
  assert.ok(
    searchDocs("$SYS.>", Number.MAX_SAFE_INTEGER).some((h) => h.slug === "spec"),
    "‘$SYS.>’ reaches the spec section documenting the reserved $SYS prefix",
  );
  // And the limit argument is HONOURED, which is what the window used to prove by accident and
  // stopped proving the moment it had slack. Asserted against the count rather than against any
  // page, so it holds whatever the corpus says: a hardcoded cut of any value fails one of these.
  assert.equal(searchDocs("cotal", 1).length, 1, "a limit of one returns one section");
  assert.equal(searchDocs("cotal", 4).length, 4, "a limit of four returns four, so the argument is read");
  assert.deepEqual(searchDocs("cotal", 0), [], "a limit of zero returns no sections");
  assert.deepEqual(searchDocs("cotal", -1), [], "a negative limit returns no sections");
  assert.ok(searchDocs("cotal.schema.json").length > 0, "a dotted path matches on its segments");

  // `refresh` is page-only: on a search it is flagged, not silently ignored.
  const searchRefresh = await runDocs({ query: "channel", refresh: true });
  assert.match(searchRefresh.text, /`refresh` applies only when reading a page/, "refresh on search is flagged");

  // Diversity: at most two sections per page in the results.
  const perPage = new Map<string, number>();
  for (const h of searchDocs("cotal")) perPage.set(h.slug, (perPage.get(h.slug) ?? 0) + 1);
  assert.ok([...perPage.values()].every((n) => n <= 2), "no page contributes more than two sections");

  // Cached term frequencies are corpus data, independent of each query's terms.
  const cached = searchDocs("cotal_send");
  assert.ok(cached.length > 0, "the cache control query has real hits");
  searchDocs("owner actor");
  assert.deepEqual(searchDocs("cotal_send"), cached, "an intervening query preserves cached frequencies and scores");
  assert.deepEqual(searchDocs("cotal_send cotal_send"), cached, "repeated query terms do not change corpus frequencies or scores");

  const none = await runDocs({ query: "zzzznotawordzzzz" });
  assert.match(none.text, /No matches/);
}
console.log("✓ 5 — BM25 section search");

// 6 — THE BUNDLE IS A BUILD ARTIFACT NOW, so the thing worth asserting moved. It used to be a
// committed file a reviewer could read, and `check:docsbundle` proved the tree matched the
// sources by diffing it. There is no tracked artifact to diff any more: the generator runs from
// this package's own `build` and `typecheck`. What has to stay true is that the BUILT module an
// agent actually calls serves EVERY page in `docs/`, at the version the release ships. A
// generator that silently dropped pages would leave `cotal_docs` answering "no such page" for
// docs that exist, and nothing else in this suite counts the corpus.
//
// The expectation is read from the filesystem rather than pinned to a number, so adding a page
// does not redden this the way a hardcoded count would; the claim is coverage, not size.
{
  const docsDir = join(repoRoot, "docs");
  // README.md is the human index; cotal_docs renders its own, so the generator excludes it.
  const expected = (await discoverDocuments(docsDir))
    .map(path => basename(path, extname(path)).toLowerCase())
    .sort();
  assert.ok(expected.length > 0, "the docs directory has pages to serve");

  const missing: string[] = [];
  for (const slug of expected) {
    const res = await runDocs({ page: slug });
    if (res.isError) missing.push(slug);
  }
  assert.deepEqual(missing, [], "the built docs module serves every page in docs/");

  // …and the three normative sources, which are not pages in `docs/` and so are not covered above.
  for (const alias of ["spec", "lang", "schema"]) {
    const res = await runDocs({ page: alias });
    assert.equal(res.isError, undefined, `the built docs module serves ${alias}`);
  }

  const shipped = JSON.parse(readFileSync(join(repoRoot, "bin", "package.json"), "utf8")).version;
  assert.equal(DOCS_VERSION, shipped, "the built module is stamped with the shipped version");
}
console.log("✓ 6 — the built docs module serves every page in docs/ at the shipped version");

{
  const sources = new Map((await discoverDocuments(join(repoRoot, "docs")))
    .map(path => [path, basename(path, extname(path)).toLowerCase()]));
  sources.set(join(repoRoot, "SPEC.md"), "spec");
  sources.set(join(repoRoot, "spec", "cotal-lang.md"), "lang");
  sources.set(join(repoRoot, "spec", "cotal.schema.json"), "schema");
  const followed = new Set<string>();
  const outsideBundle = new Set<string>();
  for (const [source, slug] of sources) {
    const page = await runDocs({ page: slug });
    let fenced = false;
    const prose = page.text.split("\n").filter(line => {
      if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return false; }
      return !fenced;
    }).join("\n");
    for (const [, href] of prose.matchAll(/(?<!!)\[[^\]\n]*\]\(([^()\s]+)(?:\s+"[^"]*")?\)/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(href)) continue;
      const path = resolve(dirname(source), decodeURIComponent(href.split(/[?#]/)[0]));
      const destination = sources.get(path);
      if (!destination) { outsideBundle.add(href); continue; }
      const linked = await runDocs({ page: href });
      assert.equal(linked.isError, undefined, `exported documentation link resolves: ${slug} -> ${href}`);
      const canonical = await runDocs({ page: destination });
      assert.equal(linked.text, canonical.text, `exported documentation link reads its intended page: ${href}`);
      followed.add(href);
    }
  }
  assert.ok(followed.has("identity-authority.mdx"), "the link census follows an authored MDX reference");
  assert.ok(followed.has("../SPEC.md#7-channels"), "the link census follows a relative spec heading");
  assert.ok(outsideBundle.size > 0, "repository source links remain outside the documentation bundle");
  for (const page of ["https://elsewhere.test/architecture.mdx", "../examples/architecture.mdx", "../packages/architecture.md"]) {
    assert.equal((await runDocs({ page })).isError, true, `unrelated paths are refused: ${page}`);
  }
  console.log(`✓ exported documentation links resolve through cotal_docs (${followed.size} destinations; ${outsideBundle.size} repository links outside the bundle)`);
}

// 7 — FAIL LOUD ON A HOLLOW SOURCE, which is the property the generator documents and the only
// thing standing between an empty page and a release that ships docs answering nothing. This
// mattered less when the artifact was committed, because a human saw the diff; now the generator
// runs unattended inside every build, so its refusal is the check.
//
// Driven through the REAL generator. The sources it reads are copied into a temp dir and the
// generator is invoked against that copy, so the repository's own docs are never modified and
// `--out` keeps the connector's artifact untouched.
{
  const gen = join(repoRoot, "scripts", "generate-docs-bundle.mjs");
  const dir = mkdtempSync(join(tmpdir(), "docs-smoke-gen-"));
  try {
    const out = join(dir, "out.ts");

    // ACCEPT CONTROL FIRST. Without it, a generator broken in some unrelated way would throw for
    // the wrong reason and the refuse legs below would pass while measuring nothing.
    execFileSync("node", [gen, "--out", out], { cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] });
    assert.match(readFileSync(out, "utf8"), /export function loadDocsBundle/, "the generator writes a bundle from the real sources");

    // The generator resolves its sources relative to its own file, so a copy of the four source
    // locations plus the script reproduces a real run against a damaged tree.
    const tree = join(dir, "tree");
    mkdirSync(join(tree, "scripts"), { recursive: true });
    cpSync(join(repoRoot, "docs"), join(tree, "docs"), { recursive: true });
    cpSync(join(repoRoot, "spec"), join(tree, "spec"), { recursive: true });
    cpSync(join(repoRoot, "SPEC.md"), join(tree, "SPEC.md"));
    mkdirSync(join(tree, "bin"), { recursive: true });
    cpSync(join(repoRoot, "bin", "package.json"), join(tree, "bin", "package.json"));
    cpSync(gen, join(tree, "scripts", "generate-docs-bundle.mjs"));
    symlinkSync(join(repoRoot, "node_modules"), join(tree, "node_modules"), "dir");
    mkdirSync(join(tree, "extensions", "connector-core", "src"), { recursive: true });
    cpSync(join(repoRoot, "extensions", "connector-core", "src", "docs-index-core.js"), join(tree, "extensions", "connector-core", "src", "docs-index-core.js"));
    const copied = join(tree, "scripts", "generate-docs-bundle.mjs");

    // ACCEPT CONTROL FOR THE COPY. The refuse legs below are only evidence if the copy itself is
    // a working tree the generator succeeds on; otherwise they would pass on a broken fixture.
    execFileSync("node", [copied, "--out", join(dir, "copy.ts")], { stdio: ["ignore", "pipe", "pipe"] });

    // AN UNCHANGED TREE KEEPS ITS FILES. The generator runs at the start of every `build` and
    // `typecheck`; a rewrite with identical bytes would make a built package look older than its
    // sources to every mtime comparison. The four files are pushed far into the past, so a rewrite
    // cannot hide behind a clock tick and nothing has to sleep.
    const stable = join(dir, "stable");
    mkdirSync(stable);
    const generated = ["out.ts", "version.generated.ts", "docs-bundle.bin", "docs-index.bin"].map((name) => join(stable, name));
    const generate = (): void => { execFileSync("node", [copied, "--out", generated[0]!], { stdio: ["ignore", "pipe", "pipe"] }); };
    const past = new Date("2001-01-01T00:00:00Z");
    const aged = (): void => { for (const file of generated) utimesSync(file, past, past); };
    const untouched = (): boolean[] => generated.map((file) => statSync(file).mtimeMs === past.getTime());
    generate();
    aged();
    generate();
    assert.deepEqual(untouched(), [true, true, true, true], "a second run over an unchanged tree leaves all four generated files as they were");

    // A CHANGED PAGE REWRITES WHAT DEPENDS ON IT, and only that: the version stamp has not moved.
    const page = join(tree, "docs", "architecture.mdx");
    writeFileSync(page, `${readFileSync(page, "utf8")}\nGenerated-file freshness probe paragraph.\n`);
    generate();
    assert.deepEqual(untouched(), [false, true, false, false], "a changed page rewrites the module, the corpus and the index, not the version stamp");
    cpSync(join(repoRoot, "docs", "architecture.mdx"), page);

    // A MISSING FILE IS WRITTEN AGAIN.
    generate();
    aged();
    rmSync(generated[3]!);
    generate();
    assert.deepEqual(untouched(), [true, true, true, false], "a missing generated file is written back and the others are left alone");
    assert.equal(readFileSync(generated[3]!).equals(readFileSync(join(dir, "docs-index.bin"))), true, "the file written back holds the index of the unchanged sources");

    // WHICH GUARD REFUSED, not merely that something threw. Measured while proving these cells:
    // with the emptiness guard removed, an empty page STILL throws — one line later, from the H1
    // title check — so a bare `assert.throws` is green either way and grades nothing. Both
    // mutations survived on exactly that. The message is therefore the assertion: it names the
    // source that is hollow and the reason, which is what a build failing unattended has to say.
    const refusal = (path: string): string => {
      try {
        execFileSync("node", [copied, "--out", path], { stdio: ["ignore", "pipe", "pipe"] });
      } catch (error) {
        return String((error as { stderr?: Buffer }).stderr ?? "");
      }
      throw new assert.AssertionError({ message: "the generator emitted a bundle from a hollow source" });
    };

    // REFUSE LEG: an empty page.
    writeFileSync(join(tree, "docs", "architecture.mdx"), "");
    assert.match(
      refusal(join(dir, "hollow.ts")),
      /gen:docsbundle: docs\/architecture\.mdx is empty/,
      "an empty source page makes the generator throw rather than emit hollow docs",
    );

    // REFUSE LEG: an empty normative source. A hollow SPEC.md is a different failure from an
    // empty page, and a generator that only guarded pages would ship a bundle with no spec.
    cpSync(join(repoRoot, "docs", "architecture.mdx"), join(tree, "docs", "architecture.mdx"));
    writeFileSync(join(tree, "SPEC.md"), "");
    assert.match(
      refusal(join(dir, "nospec.ts")),
      /gen:docsbundle: SPEC\.md is empty/,
      "an empty normative source makes the generator throw",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log("✓ 7 — the generator keeps unchanged files as they were and refuses a hollow source, naming which one");

assert.equal(networkCalls, 0, "page, index and search calls use no network");
globalThis.fetch = originalFetch;
console.log("docs.smoke: OK — 7 sections, zero network calls");
