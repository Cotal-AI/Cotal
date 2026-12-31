/**
 * Controls for the changeset-consumption guard.
 *
 * Each cell builds a throwaway pnpm workspace and runs the shipped entry point against it, so the
 * guard is graded through the same path `pnpm check:changeset-consumed` takes. The Changesets
 * modules always come from THIS repository's install, because that is the generation whose rules
 * the guard is reporting on.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { versionStepModules } from "./check-changeset-consumed.mjs";

const root = join(import.meta.dirname, "..");
const gate = join(root, "scripts/check-changeset-consumed.mjs");
const scratches = [];

const RELEASED = "synthetic-released";
const PRIVATE = "synthetic-private";

/** A two-package workspace: one released package in the fixed group, one private package standing
 *  in for `@cotal-ai/desktop`. `files` are written into `.changeset/` verbatim. */
function workspace(files) {
  const dir = mkdtempSync(join(tmpdir(), "changeset-consumed-"));
  scratches.push(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "synthetic-root", private: true, packageManager: "pnpm@11.28.2" }));
  writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  mkdirSync(join(dir, ".changeset"));
  writeFileSync(join(dir, ".changeset/config.json"), JSON.stringify({ fixed: [[RELEASED]], access: "public", baseBranch: "main" }));
  for (const manifest of [{ name: RELEASED, version: "1.2.3" }, { name: PRIVATE, version: "0.0.0", private: true }]) {
    const pkg = join(dir, "packages", manifest.name);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify(manifest));
  }
  for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, ".changeset", file), text);
  return dir;
}

const frontMatter = (entries) => `---\n${entries.map(([name, bump]) => `"${name}": ${bump}`).join("\n")}\n---\n\nsummary\n`;
const run = (dir) => spawnSync(process.execPath, [gate, dir], { encoding: "utf8", timeout: 60_000 });

/**
 * Ask the version step itself what it does with a workspace's changesets, short of writing a file.
 *
 * `changeset version` reads the packages, the config and the changesets and hands them to
 * `assembleReleasePlan` before it applies anything (`@changesets/cli` `dist/version.mjs`). This
 * makes that same call with the same three inputs, through the modules the pinned CLI resolves to,
 * so a sentence the guard prints about the version step can be held against the version step.
 * It returns the message the call threw, or undefined when it returned a plan.
 */
async function versionStepRefusal(dir) {
  const { getPackages, readConfig, readChangesets } = await versionStepModules();
  const fromCli = createRequire(createRequire(join(root, "package.json")).resolve("@changesets/cli/package.json"));
  const { assembleReleasePlan } = await import(pathToFileURL(fromCli.resolve("@changesets/assemble-release-plan")).href);
  const packages = await getPackages(dir);
  const { config, errors } = await readConfig(packages.rootDir, packages);
  assert.equal(errors, undefined, `the fixture's config is invalid: ${errors?.join("; ")}`);
  const changesets = await readChangesets(packages.rootDir);
  try {
    assembleReleasePlan(changesets, packages, config, undefined);
  } catch (error) {
    return String(error?.message ?? error);
  }
  return undefined;
}

/** A pass is graded on the files it says it read, never on its count: one file read is the same
 *  count whichever file it was, and no file read is still a pass line. */
function assertPassOver(result, files) {
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const lines = result.stdout.split("\n").filter((line) => line !== "");
  assert.equal(lines[0], `check:changeset-consumed: read ${files.length} changeset(s), every one is consumed by the version step:`, result.stdout);
  // Compared as sets, each side sorted the same way here, so the guard's own ordering is not part of the claim.
  assert.deepEqual(lines.slice(1).sort(), files.map((file) => `  .changeset/${file}`).sort(), result.stdout);
}

test("a changeset naming only the private package is refused, and the refusal names the file and the package", () => {
  const result = run(workspace({ "desktop-only.md": frontMatter([[PRIVATE, "patch"]]) }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /1 of 1 changeset\(s\) would survive/);
  assert.match(result.stderr, /\.changeset\/desktop-only\.md declares synthetic-private \(private\)/);
  assert.match(result.stderr, /Name a released package in the front matter, cotal-ai/);
});

test("a changeset naming the released package passes", () => {
  assertPassOver(run(workspace({ "released.md": frontMatter([[RELEASED, "patch"]]) })), ["released.md"]);
});

// Empty front matter names no package, so nothing in it is skipped and the version step deletes the
// file. The guard accepts it on purpose: it reports what survives, not what a changeset must name.
test("a changeset with empty front matter passes", () => {
  assertPassOver(run(workspace({ "empty.md": "---\n---\n" })), ["empty.md"]);
});

// Changesets refuses a mixed changeset outright: assemble-release-plan throws before any file is
// deleted, so the version step fails rather than leaving the file behind. Both outcomes stop a
// release, so the guard refuses this shape too and says which of the two happens.
test("a changeset naming both packages is refused as a mixed changeset", () => {
  const result = run(workspace({ "both.md": frontMatter([[PRIVATE, "patch"], [RELEASED, "patch"]]) }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /\.changeset\/both\.md declares synthetic-private \(private\), synthetic-released/);
  assert.match(result.stderr, /mixes skipped and released packages/);
  assert.match(result.stderr, /Drop the skipped package from the front matter/);
});

// The guard says the version step FAILS on a private package beside a released one. That is a
// statement about Changesets, so it is held against Changesets here: the pinned version step's own
// planning call has to throw on that fixture, name both packages, and return a plan for the same
// workspace when the changeset names the released package alone. The second half is the control,
// so a throw cannot come from the fixture being unreadable.
test("the pinned version step itself throws on a private package beside a released one", async () => {
  const mixed = await versionStepRefusal(workspace({ "both.md": frontMatter([[PRIVATE, "patch"], [RELEASED, "patch"]]) }));
  assert.ok(mixed !== undefined, "the version step returned a plan for a mixed changeset");
  assert.match(mixed, /Found mixed changeset both/);
  assert.ok(mixed.includes(PRIVATE) && mixed.includes(RELEASED), mixed);
  const released = await versionStepRefusal(workspace({ "released.md": frontMatter([[RELEASED, "patch"]]) }));
  assert.equal(released, undefined, `the version step refused a released-only changeset: ${released}`);
});

test("README.md in .changeset is not treated as a changeset", () => {
  const result = run(workspace({
    "README.md": "# Changesets\n\nThis folder has been automatically generated.\n",
    "released.md": frontMatter([[RELEASED, "patch"]]),
  }));
  // The one file read is released.md by name, so README.md was left out and not read in its place.
  assertPassOver(result, ["released.md"]);
});

test("malformed front matter is an error, not a pass", () => {
  const result = run(workspace({ "broken.md": `---\n"${RELEASED}": [\n---\n\nsummary\n` }));
  assert.equal(result.status, 2, result.stdout + result.stderr);
  // The parser's own refusal, with the front matter it could not read echoed back. A bare
  // "could not run" would also be printed for a workspace that failed to load for another reason.
  assert.match(result.stderr, /could not run: could not parse changeset - invalid YAML in frontmatter/);
  assert.ok(result.stderr.includes(`"${RELEASED}": [`), result.stderr);
  assert.doesNotMatch(result.stdout, /consumed by the version step/);
});

test("a changeset naming a package outside the workspace is an error", () => {
  const result = run(workspace({ "absent.md": frontMatter([["synthetic-absent", "patch"]]) }));
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /could not run: \.changeset\/absent\.md names synthetic-absent, which is not a package in this workspace/);
});

// The repository itself, through the real install. Without it, "refuses a private-only changeset"
// and "refuses everything" would be the same measurement, and the module resolution the guard
// depends on would never be exercised against the pinned Changesets generation.
test("this repository's own .changeset is fully consumed", (t) => {
  // The expected set is listed here from the folder itself, not taken from the guard's output, so a
  // guard that resolved another folder or read nothing cannot agree with it. Right after a release
  // the folder holds no changeset, and then the comparison would say nothing: the cell is reported
  // as skipped, which is what happened, instead of as a pass.
  const expected = readdirSync(join(root, ".changeset")).filter((file) => file.endsWith(".md") && file !== "README.md");
  if (expected.length === 0) {
    t.skip("this repository has no changeset to read right now");
    return;
  }
  assertPassOver(run(root), expected);
});

after(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});
