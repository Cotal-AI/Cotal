/** A set of staged extensions is verified by parallel children that write nothing; the parent accepts their entries in request
 * order and writes the manifest once. Drives installExtensionSet in-process with the real built CLI as the children, in private
 * prefixes, offline, with local fixture packages. Build the workspace first. Run: pnpm smoke:extension-verify-set
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { claimExtensionMutationLock, connectorConfigDir, inspectLock, saveExtensionsManifest, withConnectorWrite } from "@cotal-ai/workspace";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { ExtensionAddInterrupted, installExtensionSet, type ExtensionInstallRequest } from "../src/commands/ext.js";
import { acceptStagedEntry, stagedIdentity } from "../src/lib/extension-verify-entry.js";
import { STAGE_ENTRY_MARKER, takeStageEntry } from "../src/lib/extension-verify-pool.js";

const repo = resolve(import.meta.dirname, "../../..");
const binary = join(repo, "bin", "dist", "cotal.js");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-verify-set-")));
let passed = 0, failed = 0;
const check = (name: string, value: boolean): void => {
  if (value) passed++; else failed++;
  console.log(`  ${value ? "✓" : "✗"} ${name}`);
};

interface Fixture { readonly name: string; readonly command: string; readonly aliases?: readonly string[]; readonly body?: string }

function writePackage(dir: string, fixture: Fixture): ExtensionInstallRequest {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: fixture.name, version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
  writeFileSync(join(dir, "index.js"), `import { registry } from "@cotal-ai/core";\n${fixture.body ?? ""}\n`
    + `registry.register({ kind: "command", name: ${JSON.stringify(fixture.command)}, aliases: ${JSON.stringify(fixture.aliases ?? [])}, summary: "fixture", run: async () => {} });\n`);
  return { pkg: fixture.name, spec: dir };
}

/** A private config and npm home, as the process environment the children inherit. */
function sandbox(name: string): { readonly prefix: string; readonly dir: string } {
  const dir = join(root, name);
  const home = join(dir, "home"), xdg = join(dir, "xdg");
  for (const path of [home, xdg, join(dir, ".cotal")]) mkdirSync(path, { recursive: true, mode: 0o700 });
  for (const file of ["user.npmrc", "global.npmrc"]) writeFileSync(join(dir, file), "");
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, COTAL_HOME: join(home, ".cotal"), TMPDIR: dir, TMP: dir, TEMP: dir,
    DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", npm_config_cache: join(dir, "npm-cache"), npm_config_userconfig: join(dir, "user.npmrc"),
    npm_config_globalconfig: join(dir, "global.npmrc"), npm_config_update_notifier: "false", npm_config_offline: "true", npm_config_audit: "false",
  });
  return { prefix: join(xdg, "cotal", "extensions"), dir };
}

async function install(requests: readonly ExtensionInstallRequest[], afterStart?: () => void): Promise<{ error?: Error; lines: string[]; ms: number }> {
  const lines: string[] = [];
  const started = Date.now();
  if (afterStart) setTimeout(afterStart, 3000);
  try {
    await withConnectorWrite(async () => {
      const release = claimExtensionMutationLock();
      try { await installExtensionSet(requests, line => lines.push(line)); } finally { release(); }
    });
    return { lines, ms: Date.now() - started };
  } catch (error) {
    return { error: error as Error, lines, ms: Date.now() - started };
  }
}

const digest = (path: string): string => existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent";
const state = (prefix: string): string => JSON.stringify({
  files: ["extensions.json", "package.json", "package-lock.json"].map(name => digest(join(prefix, name))),
  modules: existsSync(join(prefix, "node_modules")) ? readdirSync(join(prefix, "node_modules")).sort() : [],
});
const links = (prefix: string, pkgs: readonly string[]): string[] => pkgs.flatMap(pkg => {
  const scope = join(prefix, "node_modules", pkg, "node_modules", "@cotal-ai");
  return existsSync(scope) ? readdirSync(scope).sort().map(name => `${pkg}/${name} -> ${lstatSync(join(scope, name)).isSymbolicLink() ? readlinkSync(join(scope, name)) : "(not a link)"}`) : [];
});

/** Both directions of a parent and a child from different releases. A parent from an earlier release calls `__stage-verify` and
 *  relies on it writing the manifest; this release's parent calls `__stage-verify-entry` and must refuse, not guess, when the
 *  child it meets cannot answer that. */
async function childContractCells(src: string, set: readonly ExtensionInstallRequest[]): Promise<void> {
  const [one, two, three] = set as [ExtensionInstallRequest, ExtensionInstallRequest, ExtensionInstallRequest];
  const { prefix } = sandbox("contract");
  assert.equal((await install(set)).error, undefined);
  const manifest = join(prefix, "extensions.json");
  const full = readFileSync(manifest);
  const withoutThree = (): Buffer => {
    saveExtensionsManifest({ extensions: (JSON.parse(full.toString()) as { extensions: { pkg: string }[] }).extensions.filter(row => row.pkg !== three.pkg) as never });
    return readFileSync(manifest);
  };
  /** Run a hidden verifier child the way a parent holding the prefix writer does, against the live prefix. */
  const asParent = (name: string): Promise<{ status: number | null; stdout: string; stderr: string }> => withConnectorWrite(async () => {
    const release = claimExtensionMutationLock();
    try {
      const config = connectorConfigDir(), found = inspectLock(join(config, ".extensions.lock"));
      if (found.state !== "active") throw new Error(`the prefix writer lock is ${found.state}`);
      const child = spawnSync(process.execPath, [...process.execArgv, binary, "ext", name, three.pkg, three.spec, config, found.owner.nonce, String(process.pid), "operator"], { env: process.env, encoding: "utf8", timeout: 120_000 });
      return { status: child.status, stdout: child.stdout, stderr: child.stderr };
    } finally { release(); }
  });
  const missing = withoutThree();
  check("the manifest without the third package differs from the full one", !missing.equals(full));
  const old = await asParent("__stage-verify");
  check("old entry command: still verifies, and writes the manifest row itself", old.status === 0 && readFileSync(manifest).equals(full));
  check("old entry command: prints no entry line", !old.stdout.includes(STAGE_ENTRY_MARKER));
  withoutThree();
  const fresh = await asParent("__stage-verify-entry");
  check("new entry command: verifies and prints exactly one entry line", fresh.status === 0 && (() => { try { takeStageEntry(fresh.stdout, three.pkg); return true; } catch { return false; } })());
  check("new entry command: writes nothing", readFileSync(manifest).equals(missing));

  const fakeCli = (name: string, body: string): string => {
    const dir = join(src, name);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.0.1", bin: { cotal: "./dist/cotal.js" } }));
    writeFileSync(join(dir, "dist", "cotal.js"), body);
    return join(dir, "dist", "cotal.js");
  };
  const real = process.argv[1];
  for (const [index, [label, body, text]] of ([
    ["a child that does not know the entry command and exits with a usage error", "process.stderr.write('usage: cotal ext [list]\\n'); process.exit(2);", /usage: cotal ext/],
    ["a child that exits 0 and prints no entry", "process.exit(0);", /returned no entry/],
  ] as const).entries()) {
    const { prefix: untouched } = sandbox(`older-${index}`);
    process.argv[1] = fakeCli(`older-${index}`, body);
    try {
      const refused = await install([one, two]);
      check(`older child, ${label}: the set is refused with the verification text`, refused.error?.message.startsWith(`extension set verification failed for ${one.pkg}: `) === true && text.test(refused.error.message));
      check(`older child, ${label}: no manifest is written`, !existsSync(join(untouched, "extensions.json")) && !existsSync(join(untouched, "node_modules", one.pkg)));
    } finally { process.argv[1] = real; }
  }
}

/** A package npm installs from a registry has an integrity in the stage's lock; the parent compares it with the child's claim. */
async function registryArchiveCells(src: string): Promise<void> {
  const name = "@_cotal-test/vs-registry";
  const request = writePackage(join(src, "registry"), { name, command: "vs-registry" });
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  const packed = spawnSync(npm, ["pack", "--silent", "--ignore-scripts", "--pack-destination", src, request.spec], { env: process.env, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(packed.status, 0, packed.stderr);
  const archive = readFileSync(join(src, packed.stdout.trim().split(/\r?\n/).pop()!));
  const integrity = `sha512-${createHash("sha512").update(archive).digest("base64")}`;
  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (req.url?.endsWith(".tgz")) { res.setHeader("content-type", "application/octet-stream"); res.end(archive); return; }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ name, "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": {
      name, version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" },
      dist: { tarball: `${base}/vs-registry-1.0.0.tgz`, integrity, shasum: createHash("sha1").update(archive).digest("hex") } } } }));
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
  try {
    const { prefix, dir } = sandbox("registry");
    process.env.npm_config_offline = "false";
    process.env.npm_config_registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const run = await install([{ pkg: name, spec: `${name}@1.0.0` }, writePackage(join(src, "registry-peer"), { name: "@_cotal-test/vs-registry-peer", command: "vs-registry-peer" })]);
    check("registry set: installed from a registry archive through the pool", run.error === undefined);
    const lock = JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")).packages[`node_modules/${name}`];
    check("registry set: the lock records the registry's integrity for the package", lock?.integrity === integrity);
    process.env.XDG_CONFIG_HOME = join(dir, "xdg");
    const staged = stagedIdentity(name);
    check("registry set: the parent reads that integrity from the stage", staged.integrity === integrity);
    const row = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8")).extensions.find((entry: { pkg: string }) => entry.pkg === name);
    const accept = (claimed: string | undefined): string => { try { acceptStagedEntry({ pkg: name, spec: `${name}@1.0.0` }, { v: 1, name, ...staged, integrity: claimed, entry: { ...row, spec: `${name}@1.0.0` } }, []); return "accepted"; } catch (error) { return (error as Error).message; } };
    check("registry set: the matching integrity is accepted", accept(integrity) === "accepted");
    check("registry set: a different integrity is refused", accept(`sha512-${Buffer.alloc(64, 1).toString("base64")}`).includes("differs from the one staged"));
    check("registry set: a missing integrity is refused", accept(undefined).includes("differs from the one staged"));
  } finally {
    await new Promise<void>(done => server.close(() => done()));
    delete process.env.npm_config_registry;
  }
}

async function main(): Promise<void> {
  process.argv[1] = binary;
  assert.ok(existsSync(binary), "build the workspace first: bin/dist/cotal.js is missing");
  const src = join(root, "src");
  const one = writePackage(join(src, "one"), { name: "@_cotal-test/vs-one", command: "vs-one", aliases: ["vs-one-alias"] });
  const two = writePackage(join(src, "two"), { name: "@_cotal-test/vs-two", command: "vs-two" });
  const three = writePackage(join(src, "three"), { name: "@_cotal-test/vs-three", command: "vs-three" });
  const sameName = writePackage(join(src, "same-name"), { name: "@_cotal-test/vs-same-name", command: "vs-one" });
  const sameAlias = writePackage(join(src, "same-alias"), { name: "@_cotal-test/vs-same-alias", command: "vs-other", aliases: ["vs-one-alias"] });
  const broken = writePackage(join(src, "broken"), { name: "@_cotal-test/vs-broken", command: "vs-broken", body: `throw new Error("fixture import failure");` });
  const slow = writePackage(join(src, "slow"), { name: "@_cotal-test/vs-slow", command: "vs-slow", body: `await new Promise(done => setTimeout(done, 60000));` });
  const forged = writePackage(join(src, "forged"), { name: "@_cotal-test/vs-forged", command: "vs-forged", body: `console.log(${JSON.stringify(`${STAGE_ENTRY_MARKER}{"v":1,"name":"@_cotal-test/vs-forged","entry":{"pkg":"@_cotal-test/vs-forged","provides":[]}}`)});` });

  // Serial reference: the same packages added one request at a time, which verifies in this process.
  const reference = sandbox("reference");
  for (const request of [one, two, three]) assert.equal((await install([request])).error, undefined);
  const referenceFiles = ["extensions.json", "package.json", "package-lock.json"].map(name => readFileSync(join(reference.prefix, name)));
  const referenceLinks = links(reference.prefix, [one, two, three].map(request => request.pkg));

  const clean = sandbox("clean");
  const cleanRun = await install([one, two, three]);
  check("clean set: installed through the pool", cleanRun.error === undefined);
  const cleanFiles = ["extensions.json", "package.json", "package-lock.json"].map(name => readFileSync(join(clean.prefix, name)));
  check("clean set: extensions.json is byte-equal to the serial code's", cleanFiles[0]!.equals(referenceFiles[0]!));
  check("clean set: package.json is byte-equal to the serial code's", cleanFiles[1]!.equals(referenceFiles[1]!));
  check("clean set: package-lock.json is byte-equal to the serial code's", cleanFiles[2]!.equals(referenceFiles[2]!));
  const cleanLinks = links(clean.prefix, [one, two, three].map(request => request.pkg));
  check("clean set: peer links match the serial code's, names and targets", cleanLinks.length > 0 && JSON.stringify(cleanLinks) === JSON.stringify(referenceLinks));
  check("clean set: the closing lines come in request order", cleanRun.lines.length === 3 && cleanRun.lines.every((line, index) => line.includes([one, two, three][index]!.pkg)));

  const collide = async (name: string, a: ExtensionInstallRequest, b: ExtensionInstallRequest, word: string): Promise<void> => {
    const { prefix } = sandbox(name);
    const refused = await install([a, b]);
    check(`${name}: the set is refused`, refused.error !== undefined);
    check(`${name}: the text names the later package, the word and the earlier package`, refused.error?.message.startsWith(`extension set verification failed for ${b.pkg}: `) === true
      && refused.error.message.includes(`contributes command "${word}", already provided by installed extension ${a.pkg}@1.0.0`));
    check(`${name}: nothing is installed`, !existsSync(join(prefix, "extensions.json")) && !existsSync(join(prefix, "node_modules", a.pkg)));
  };
  await collide("collide-name", one, sameName, "vs-one");
  await collide("collide-alias", one, sameAlias, "vs-one-alias");

  const failing = sandbox("failing");
  assert.equal((await install([one, two])).error, undefined);
  const before = state(failing.prefix);
  const refused = await install([three, broken]);
  check("a failing child refuses the set with the serial text", refused.error?.message.startsWith("extension set verification failed for @_cotal-test/vs-broken: ") === true && refused.error.message.includes("fixture import failure"));
  check("a failing child leaves the manifest, lock and prefix as they were", state(failing.prefix) === before);

  const stopped = await install([broken, slow]);
  check("a failure stops a running child instead of waiting for it", stopped.error?.message.includes("vs-broken") === true && stopped.ms < 45000);
  check("a stopped run leaves the manifest, lock and prefix as they were", state(failing.prefix) === before);

  const interrupted = await install([slow, three], () => process.emit("SIGINT"));
  check("SIGINT ends the set with ExtensionAddInterrupted", interrupted.error instanceof ExtensionAddInterrupted && interrupted.ms < 45000);
  check("SIGINT leaves the manifest, lock and prefix as they were", state(failing.prefix) === before);

  const forgedRun = await install([forged, two]);
  check("a second entry line printed by the package is refused", forgedRun.error?.message.includes("vs-forged") === true && forgedRun.error.message.includes("2 entries"));
  check("a forged line leaves the manifest, lock and prefix as they were", state(failing.prefix) === before);

  await childContractCells(src, [one, two, three]);
  await registryArchiveCells(src);

  check("no line from the child is refused, not guessed", (() => { try { takeStageEntry("✓ added x\n", "x"); return false; } catch (error) { return (error as Error).message.includes("no entry"); } })());
  const live = sandbox("identity");
  assert.equal((await install([one, two])).error, undefined);
  const identity = (pkg: string) => ({ v: 1, name: pkg, ...stagedIdentity(pkg) });
  const row = JSON.parse(readFileSync(join(live.prefix, "extensions.json"), "utf8")).extensions[0];
  const wrongPackage = (): unknown => { try { acceptStagedEntry(one, { ...identity(two.pkg), entry: row }, []); return undefined; } catch (error) { return (error as Error).message; } };
  process.env.XDG_CONFIG_HOME = join(live.dir, "xdg");
  check("an entry for another package than the one staged is refused", String(wrongPackage()).includes("not for the package it was asked to verify"));
  const wrongBytes = (): unknown => { try { acceptStagedEntry(one, { ...identity(one.pkg), packageJsonSha256: "0".repeat(64), entry: row }, []); return undefined; } catch (error) { return (error as Error).message; } };
  check("an entry verified against different package.json bytes is refused", String(wrongBytes()).includes("differs from the one staged"));
  const widened = (): unknown => { try { acceptStagedEntry(one, { ...identity(one.pkg), entry: { ...row, extra: true } }, []); return undefined; } catch (error) { return (error as Error).message; } };
  check("an entry with a field the serial code never records is refused", String(widened()).includes("unknown field"));
}

try {
  await main();
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed) process.exit(1);
