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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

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

test("a changeset naming only the private package is refused, and the refusal names the file and the package", () => {
  const result = run(workspace({ "desktop-only.md": frontMatter([[PRIVATE, "patch"]]) }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /1 of 1 changeset\(s\) would survive/);
  assert.match(result.stderr, /\.changeset\/desktop-only\.md declares synthetic-private \(private\)/);
  assert.match(result.stderr, /Name a released package in the front matter, cotal-ai/);
});

test("a changeset naming the released package passes", () => {
  const result = run(workspace({ "released.md": frontMatter([[RELEASED, "patch"]]) }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /read 1 changeset\(s\), every one is consumed by the version step/);
});

// Empty front matter names no package, so nothing in it is skipped and the version step deletes the
// file. The guard accepts it on purpose: it reports what survives, not what a changeset must name.
test("a changeset with empty front matter passes", () => {
  const result = run(workspace({ "empty.md": "---\n---\n" }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /read 1 changeset\(s\), every one is consumed by the version step/);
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

test("README.md in .changeset is not treated as a changeset", () => {
  const result = run(workspace({
    "README.md": "# Changesets\n\nThis folder has been automatically generated.\n",
    "released.md": frontMatter([[RELEASED, "patch"]]),
  }));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  // One, not two: the count is what shows README.md was left out rather than read and accepted.
  assert.match(result.stdout, /read 1 changeset\(s\), every one is consumed by the version step/);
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
  assert.match(result.stderr, /synthetic-absent, which is not a package in this workspace/);
});

// The repository itself, through the real install. Without it, "refuses a private-only changeset"
// and "refuses everything" would be the same measurement, and the module resolution the guard
// depends on would never be exercised against the pinned Changesets generation.
test("this repository's own .changeset is fully consumed", () => {
  const result = run(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /read \d+ changeset\(s\), every one is consumed by the version step/);
});

after(() => {
  for (const dir of scratches) rmSync(dir, { recursive: true, force: true });
});
