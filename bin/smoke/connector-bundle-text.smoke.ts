/**
 * Every connector bundle that ships into a long-running process is one-byte text.
 *
 * A seat's bundle is held in V8 as one string for the process's life. V8 stores a string as
 * one byte per character only while every character is Latin-1; a single character above U+00FF
 * makes the whole 5 MB two-byte. The claude connector's bundle had 388 such characters, 325 of them
 * em dashes in comments, and that alone cost 5.7 MiB of V8's large-object space per seat.
 *
 * esbuild escapes non-ASCII in strings and identifiers by default, so comments are the only way one
 * reaches a bundle, and `--minify-whitespace` drops comments while keeping every identifier. This
 * reads the BUILT bundles, produced here by each package's own `bundle` script, and fails on any
 * character above U+00FF. If a bundle shortens internal identifiers to fit the desktop size budget,
 * the build must also keep function and class names for runtime diagnostics. The literal counts
 * make a new esbuild call fail until it is accounted for and its flags checked.
 *
 * Run: pnpm smoke:connector-bundle-text
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { extractTarball, packPackage } from "../../scripts/post-publish-install-probe.mjs";

const { check, finish } = createSuite();
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

/** Each package whose bundles load into a long-running process, with how many bundles it emits. */
const PACKAGES: ReadonlyArray<readonly [string, number]> = [
  ["extensions/connector-claude-code", 7],
  // Public entry, factory, host and the personal-session entry.
  ["extensions/connector-codex", 4],
  ["extensions/connector-hermes", 4],
  ["extensions/connector-jcode", 4],
  ["extensions/connector-opencode", 5],
  ["extensions/pi", 3],
  ["extensions/cmux", 2],
  ["extensions/herdr", 2],
  ["extensions/orca", 2],
  ["extensions/tmux", 2],
];
const EXPECTED_BUNDLES = 35;

/** A step that copies one of connector-core's prebuilt docs data files beside the bundles. It emits
 *  no JavaScript, so it is neither a bundle nor a way for another bundler to slip in. */
const DOCS_DATA_COPY = /^node -e "require\('node:fs'\)\.copyFileSync\('\.\.\/connector-core\/src\/docs-(?:index|bundle)\.bin','[^']+\.bin'\)"$/;
// These pi entrypoints are transpiled without bundling.
const PI_HELPERS = "esbuild src/spawn-entry.ts src/spawn-discovery.ts src/trust-entry.ts src/trust.ts --platform=node --format=esm --target=node22 --outdir=dist";

/** Every esbuild call in a package's `bundle` script: its `--outfile`, plus what is wrong with it. */
function bundleCalls(pkgDir: string): { outs: string[]; problems: string[] } {
  const pkg = JSON.parse(readFileSync(join(repoRoot, pkgDir, "package.json"), "utf8")) as { scripts?: Record<string, string> };
  const script = pkg.scripts?.bundle;
  if (script === undefined) return { outs: [], problems: [`${pkgDir} has no bundle script`] };
  const outs: string[] = [];
  const problems: string[] = [];
  for (const call of script.split(" && ")) {
    if (DOCS_DATA_COPY.test(call.trim())) continue;
    if (pkgDir === "extensions/pi" && call === PI_HELPERS) continue;
    if (!call.trimStart().startsWith("esbuild")) problems.push(`${pkgDir}: bundle runs something other than esbuild: ${call}`);
    if (!call.includes(" --minify-whitespace ")) problems.push(`${pkgDir}: esbuild call without --minify-whitespace: ${call}`);
    const flags = new Set(call.split(/\s+/));
    if ((flags.has("--minify") || flags.has("--minify-identifiers")) && !flags.has("--keep-names")) {
      problems.push(`${pkgDir}: esbuild shortens identifiers without preserving function and class names: ${call}`);
    }
    const out = /--outfile=(\S+)/.exec(call);
    if (out === null) problems.push(`${pkgDir}: esbuild call with no --outfile: ${call}`);
    else outs.push(out[1]!);
  }
  return { outs, problems };
}

const importPacked = `
import assert from 'node:assert/strict';
const [core, entry, expected] = process.argv.slice(1);
const { commitPlugin, registry, stagePlugin } = await import(core);
const refs = JSON.parse(expected);
const { default: factory } = await import(entry);
assert(refs.length);
for (const { kind, name } of refs) assert(!registry.has(kind, name));
const staged = await stagePlugin(registry, factory);
assert.deepEqual(staged.map(({ kind, name }) => ({ kind, name })), refs);
const scope = commitPlugin(registry, staged);
for (const provider of staged) assert.equal(registry.resolve(provider.kind, provider.name), provider);
scope.dispose();
for (const { kind, name } of refs) assert(!registry.has(kind, name));
`;

const importPublic = `
import assert from 'node:assert/strict';
const [pkg, expected] = process.argv.slice(1);
const { registry } = await import('@cotal-ai/core');
const refs = JSON.parse(expected);
for (const { kind, name } of refs) assert(!registry.has(kind, name));
await import(pkg);
for (const { kind, name } of refs) assert(registry.has(kind, name), kind + '/' + name);
`;

function verifyPack(pkgDir: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "cotal-packed-plugin-"));
  try {
    const dir = extractTarball(packPackage(join(repoRoot, pkgDir), scratch), scratch);
    const file = join(dir, "package.json");
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    const declaration = pkg.cotal;
    const core = JSON.parse(readFileSync(join(repoRoot, "packages/core/package.json"), "utf8")).version;
    check(`${pkgDir} ships metadata for its bundled core`, declaration?.core === core && declaration.contract === 1);
    const refs = declaration.provides.map(({ kind, name }: { kind: string; name: string }) => ({ kind, name }));
    const node = (args: string[]): void => {
      const { NODE_OPTIONS: _options, ...env } = process.env;
      execFileSync(process.execPath, args, { cwd: scratch, env, stdio: ["ignore", "ignore", "inherit"] });
    };
    const url = (path: string): string => pathToFileURL(path).href;
    node(["--input-type=module", "-e", importPacked, url(join(repoRoot, "packages/core/dist/index.js")), url(join(dir, pkg.imports["#cotal-plugin"])), JSON.stringify(refs)]);
    check(`${pkgDir} packs a working, inert factory without node_modules`, !existsSync(join(dir, "node_modules")));
    node([join(repoRoot, "bin/dist/cotal.js"), "ext", "manifest", dir]);
    const regenerated = JSON.parse(readFileSync(file, "utf8")).cotal;
    check(`${pkgDir} build and CLI declarations match`, JSON.stringify(regenerated) === JSON.stringify(declaration), regenerated);
    // The app and the published package resolve the app's ordinary core peer through npm layout.
    const scope = join(scratch, "node_modules", "@cotal-ai");
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(repoRoot, "packages/core"), join(scope, "core"), "junction");
    renameSync(dir, join(scope, pkg.name.split("/")[1]));
    node(["--input-type=module", "-e", importPublic, pkg.name, JSON.stringify(refs)]);
    check(`${pkgDir} public import registers into the app's core`, true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

let checked = 0;
let scanned = 0;
for (const [pkgDir, count] of PACKAGES) {
  const { outs: declared, problems } = bundleCalls(pkgDir);
  check(`${pkgDir} keeps bundle text one-byte and preserves function and class names`, problems.length === 0, problems);
  check(`${pkgDir} declares ${count} bundles`, declared.length === count, declared);
  // Built by the shipped script, so the bytes asserted on are the bytes a release produces.
  execFileSync("pnpm", ["run", "bundle"], { cwd: join(repoRoot, pkgDir), stdio: "pipe" });
  for (const out of declared) {
    const text = readFileSync(join(repoRoot, pkgDir, out), "utf8");
    const above = text.match(/[^\u0000-ÿ]/gu) ?? [];
    check(`${pkgDir}/${out} is one-byte text`, above.length === 0, { above: above.length, sample: [...new Set(above)].slice(0, 8) });
    checked += 1;
    scanned += text.length;
  }
  verifyPack(pkgDir);
}

check(`every connector bundle was read (${EXPECTED_BUNDLES} expected)`, checked === EXPECTED_BUNDLES, checked);
console.log(`  bundles checked: ${checked}, characters scanned: ${scanned}`);

finish();
