import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { copyConnectorTree } from "@cotal-ai/workspace";
import { reclaimAbandonedExtensionStages, recoverExtensionPromotion, assertStageVerifier, stageExtensions } from "../src/lib/extension-stage.js";

const originalConfig = process.env.XDG_CONFIG_HOME;
const roots: string[] = [];
let passed = 0;
try {
const forbidden = mkdtempSync(join(tmpdir(), "promotion-forged-"));
roots.push(forbidden);
assert.throws(() => assertStageVerifier(process.ppid, forbidden, "forged"), /no live prefix writer/);
console.log("forged staged verifier has no mutation authority");
passed++;

if (process.platform !== "win32") {
  const root = mkdtempSync(join(tmpdir(), "promotion-copy-mode-"));
  roots.push(root);
  const source = join(root, "stage", "node_modules");
  const actual = join(root, "live", "node_modules");
  const expected = join(root, "control", "node_modules");
  const previous = process.umask(0o022);
  try {
    for (const prefix of [source, actual, expected]) mkdirSync(join(prefix, ".bin"), { recursive: true });
    for (const [name, mode] of [["private", 0o700], ["group-write", 0o775]] as const) {
      const directory = join(source, name);
      mkdirSync(directory);
      writeFileSync(join(directory, "cli.js"), "fixture");
      chmodSync(directory, mode);
    }
    symlinkSync("../private/cli.js", join(source, ".bin", "fixture"));
    for (const destination of [actual, expected]) {
      const bin = join(destination, ".bin", "fixture");
      symlinkSync("../old/cli.js", bin);
      unlinkSync(bin); // Promotion removes the previous link before copying the verified prefix.
    }
    cpSync(source, expected, { recursive: true, verbatimSymlinks: true });
    copyConnectorTree(source, actual);
    const modes = (prefix: string) => ["private", "group-write"].map(name => (lstatSync(join(prefix, name)).mode & 0o777).toString(8));
    assert.deepEqual(modes(actual), modes(expected), "promotion must match unfiltered cpSync directory modes");
    assert.equal(readlinkSync(join(actual, ".bin", "fixture")), "../private/cli.js");
    console.log(`promotion preserves unfiltered POSIX directory modes (${modes(actual).join(", ")}) and relative bin links`);
  } finally { process.umask(previous); }
  passed++;
}

if (process.platform !== "win32") {
  const root = mkdtempSync(join(tmpdir(), "promotion-linked-"));
  roots.push(root);
  const physical = join(root, "physical"), linked = join(root, "linked");
  mkdirSync(physical, { mode: 0o700 });
  symlinkSync(physical, linked);
  process.env.XDG_CONFIG_HOME = linked;
  const stage = stageExtensions();
  try {
    writeFileSync(join(stage.prefix, "whole"), "new");
    stage.promote();
    assert.equal(readFileSync(join(physical, "cotal", "extensions", "whole"), "utf8"), "new");
    assert(!existsSync(join(linked, "cotal", ".extensions-promotion.json")));
  } finally { stage.discard(); }
  console.log("promotion through a private symlinked config root preserves its physical prefix");
  passed++;
}

if (process.platform !== "win32") {
  const shared = (path: string): string[] => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return [];
    return [...((info.mode & 0o022) !== 0 ? [path] : []), ...(info.isDirectory() ? readdirSync(path).flatMap(name => shared(join(path, name))) : [])];
  };
  for (const existing of [false, true]) {
    const root = mkdtempSync(join(tmpdir(), "promotion-umask-"));
    roots.push(root);
    process.env.XDG_CONFIG_HOME = root;
    if (existing) { mkdirSync(join(root, "cotal", "extensions", "node_modules"), { recursive: true, mode: 0o755 }); writeFileSync(join(root, "cotal", "extensions", "package.json"), "{}", { mode: 0o644 }); }
    const previous = process.umask(0o002);
    try {
      const stage = stageExtensions();
      try { assert.deepEqual(shared(stage.prefix), []); } finally { stage.discard(); }
    } finally { process.umask(previous); }
  }
  console.log("a stage made under a umask of 0002 holds no group or other write, with and without a live prefix");
  passed++;
}

for (const state of ["prepared", "old-renamed", "new-promoted"] as const) {
  const root = mkdtempSync(join(tmpdir(), "promotion-state-"));
  roots.push(root);
  process.env.XDG_CONFIG_HOME = root;
  const config = join(root, "cotal"); mkdirSync(config, { mode: 0o700 });
  const live = join(config, "extensions"), wrapper = join(config, ".extensions.stage-Ab1234"), stage = `${wrapper}.ready`, old = join(config, ".extensions.rollback-proof");
  mkdirSync(live); writeFileSync(join(live, "whole"), "old");
  mkdirSync(wrapper, { mode: 0o700 }); mkdirSync(stage); writeFileSync(join(stage, "whole"), "new");
  const stat = lstatSync(stage), oldStat = lstatSync(live);
  writeFileSync(join(config, ".extensions-promotion.json"), JSON.stringify({ v: 1, root: live, stage, old,
    oldIdentity: { dev: String(oldStat.dev), ino: String(oldStat.ino), birth: oldStat.birthtimeMs },
    stageIdentity: { dev: String(stat.dev), ino: String(stat.ino), birth: stat.birthtimeMs } }), { mode: 0o600 });
  reclaimAbandonedExtensionStages();
  assert.ok(existsSync(wrapper), "cleanup leaves the wrapper of a journaled stage alone");
  assert.equal(readFileSync(join(stage, "whole"), "utf8"), "new", "cleanup leaves a journaled ready copy alone");
  if (state !== "prepared") renameSync(live, old);
  if (state === "new-promoted") renameSync(stage, live);
  recoverExtensionPromotion();
  assert.equal(readFileSync(join(live, "whole"), "utf8"), "new");
  assert(!existsSync(stage) && !existsSync(old));
  assert(!existsSync(join(config, ".extensions-promotion.json")));
  console.log(`promotion ${state}: complete verified new prefix recovered`);
  passed++;
}
emitSentinel({ passed, failed: 0 });
} finally {
  if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalConfig;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
