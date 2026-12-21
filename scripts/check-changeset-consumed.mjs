#!/usr/bin/env node
/**
 * Would `changeset version` consume every file in `.changeset/`, or leave one behind?
 *
 * THE DEFECT. `changeset version` deletes a changeset file only when NONE of the packages it names
 * is skipped: `@changesets/apply-release-plan@8.1.1/dist/index.mjs:303-323` guards the `fs.rm` with
 * `!changeset.releases.some((release) => shouldSkipPackage(...))`. `@cotal-ai/desktop` is private,
 * and `@changesets/config@4.0.1/dist/index.mjs:779-785` defaults `privatePackages.version` to
 * false, so `@changesets/should-skip-package@1.0.0/dist/index.mjs:4` skips it. A changeset that
 * names only that package therefore survives the version step, the version PR carries it, and the
 * release workflow's pack job refuses the publish plan at "Require a complete publish plan". That
 * has stopped a release three times.
 *
 * NOTHING NOTICED AT REVIEW TIME. `changeset status` exits 0 on such a file, because the release
 * plan it reads carries the changeset in `changesets` while `releases` is empty, and the only error
 * it raises is for changed packages with NO changeset at all
 * (`@changesets/cli@3.0.3/dist/status.mjs:22-30`).
 *
 * A changeset that names a skipped package BESIDE a released one is refused here too, for a second
 * reason: `@changesets/assemble-release-plan@7.0.0/dist/index.mjs:326` throws on a mixed changeset,
 * so the version step fails outright rather than leaving a file behind. That check sorts the
 * packages with the same `shouldSkipPackage` call (`:321-325`), so a private package counts as
 * skipped there as an ignored one does, though its message says "ignored" for both. The control
 * suite makes that planning call on a private-beside-released fixture and requires the throw.
 *
 * A changeset with EMPTY front matter names no package, so no release of it is skipped: the same
 * guard deletes it, and it is accepted here. The rule is about skipped packages, not about a
 * changeset having to name one.
 *
 * THE RULE IS NOT TRANSCRIBED HERE. The skip decision, the config defaults, workspace membership
 * and the front-matter parse all come from the Changesets modules the version step itself runs. A
 * second copy of `shouldSkipPackage` would be a second thing to keep in step with the one that
 * decides, and it was a change in a Changesets DEFAULT that opened this hole.
 *
 *   node scripts/check-changeset-consumed.mjs [workspace-dir]
 *
 * Exit 0 when every changeset is consumed, 1 when one survives, 2 when the check could not run.
 */
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainEntry } from "./main-entry.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The four Changesets modules the version step runs, taken from the `@changesets/cli` this
 * repository's own `changeset` binary resolves to.
 *
 * RESOLUTION GOES THROUGH THAT CLI RATHER THAN THROUGH A BARE SPECIFIER. An install can hold two
 * generations of these packages at once, and the older one answers the opposite way:
 * `@changesets/config@3.1.4` defaults `privatePackages.version` to true, so a private package's
 * changeset would read as consumed while the pinned CLI leaves it in the tree. Resolving from the
 * CLI's own directory picks the generation that CLI depends on.
 */
export async function versionStepModules(root = ROOT) {
  const fromRoot = createRequire(join(root, "package.json"));
  const fromCli = createRequire(fromRoot.resolve("@changesets/cli/package.json"));
  const load = (specifier) => import(pathToFileURL(fromCli.resolve(specifier)).href);
  const [manypkg, config, read, skip] = await Promise.all([
    load("@manypkg/get-packages"),
    load("@changesets/config"),
    load("@changesets/read"),
    load("@changesets/should-skip-package"),
  ]);
  return {
    getPackages: manypkg.getPackages,
    readConfig: config.readConfig,
    readChangesets: read.readChangesets,
    shouldSkipPackage: skip.shouldSkipPackage,
  };
}

/** Why Changesets skips a package, in the words of the three clauses of `shouldSkipPackage`. The
 *  library decides; these labels only explain a decision it has already made. */
function skipReasons(pkg, config) {
  const reasons = [];
  if (config.ignore.includes(pkg.packageJson.name)) reasons.push("ignored in .changeset/config.json");
  if (pkg.packageJson.private && !config.privatePackages.version) reasons.push("private");
  if (!pkg.packageJson.version) reasons.push("no version");
  return reasons.join(", ");
}

/**
 * The changeset files that were read, and the ones `changeset version` would not consume, both
 * sorted by file name. The files read are returned so a pass can name what it covers: "nothing
 * survives" over no file, over the wrong file and over the right thirty are different statements,
 * and a count alone cannot tell the last two apart.
 *
 * Reading is all it does: no git ref is passed to `readChangesets`, so nothing here runs git or
 * writes a byte, and the check is safe inside `pnpm check` and on a pull request.
 */
export async function survivingChangesets(cwd, modules) {
  const { getPackages, readConfig, readChangesets, shouldSkipPackage } = modules;
  const packages = await getPackages(cwd);
  // `readConfig` reports rather than throws, the way the CLI's own wrapper reads it. An invalid
  // config leaves `config` undefined, and a check that carried on from there would read every
  // package as released.
  const { config, errors } = await readConfig(packages.rootDir, packages);
  if (errors != null) throw new Error(`.changeset/config.json is invalid: ${errors.join("; ")}`);
  const changesets = await readChangesets(packages.rootDir);
  const byName = new Map(packages.packages.map((pkg) => [pkg.packageJson.name, pkg]));
  const options = { ignore: config.ignore, allowPrivatePackages: config.privatePackages.version };
  const read = [];
  const surviving = [];
  for (const changeset of [...changesets].sort((a, b) => a.id.localeCompare(b.id))) {
    const file = `.changeset/${changeset.id}.md`;
    read.push(file);
    const skipped = [];
    const released = [];
    for (const { name } of changeset.releases) {
      const pkg = byName.get(name);
      if (!pkg) throw new Error(`${file} names ${name}, which is not a package in this workspace`);
      if (!shouldSkipPackage(pkg, options)) {
        released.push(name);
        continue;
      }
      const why = skipReasons(pkg, config);
      skipped.push(why ? `${name} (${why})` : name);
    }
    if (skipped.length > 0) surviving.push({ file, skipped, released });
  }
  return { read, surviving };
}

/** What to print for one surviving changeset: the file, every package it declares, what the version
 *  step does with it, and what to write instead. */
export function refusalLines({ file, skipped, released }) {
  const lines = [`  ${file} declares ${[...skipped, ...released].join(", ")}`];
  if (released.length === 0) {
    lines.push("    `changeset version` keeps a changeset whose packages it all skips, so the file stays in");
    lines.push("    .changeset/ and the release workflow's pack job refuses the publish plan.");
    lines.push("    Name a released package in the front matter, cotal-ai for a change that ships with the binary.");
  } else {
    lines.push("    `changeset version` fails on a changeset that mixes skipped and released packages.");
    lines.push("    Drop the skipped package from the front matter; the released ones carry the change.");
  }
  return lines;
}

if (isMainEntry(import.meta.url)) {
  try {
    const cwd = process.argv[2] ? resolve(process.argv[2]) : ROOT;
    const { read, surviving } = await survivingChangesets(cwd, await versionStepModules());
    if (surviving.length === 0) {
      console.log(`check:changeset-consumed: read ${read.length} changeset(s), every one is consumed by the version step:`);
      for (const file of read) console.log(`  ${file}`);
    } else {
      console.error(`check:changeset-consumed: ${surviving.length} of ${read.length} changeset(s) would survive \`changeset version\`:`);
      for (const entry of surviving) for (const line of refusalLines(entry)) console.error(line);
      // `exitCode` rather than `exit`, because stderr is a pipe under a test runner and under CI,
      // writes to a pipe are asynchronous, and `process.exit` can cut the refusal the reader needs.
      process.exitCode = 1;
    }
  } catch (error) {
    // EXIT 2, NOT 1. A check that cannot run is not a verdict on the tree, and a reader told "a
    // changeset would survive" by a tool that read nothing has been told something false.
    console.error(`check:changeset-consumed: could not run: ${error?.message ?? error}`);
    process.exitCode = 2;
  }
}
