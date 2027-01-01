import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel } from "@cotal-ai/smoke-kit";

// A connector set is copied from a `seed` folder that others may be allowed to read. That alone must not keep the set: it
// gets the same answer as a set with a private `seed`. Others who may write there do keep it, and so does everything else
// that kept it before: a link, a holder, a writer, an unfinished write, and a process that can't be inspected.
if (process.platform !== "linux" && process.platform !== "darwin") {
  console.log("SKIP connector seed folder: Windows decides by access lists");
  emitSentinel({ passed: 0, failed: 0 });
  process.exit(0);
}
const UNINSPECTED = "local process liveness could not be verified", UNAVAILABLE = "local process checks are unavailable on this platform";
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "seed-folder-")));
const entry = join(root, "node_modules/cotal-ai/dist/cotal.js");
mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
writeFileSync(entry, "");
writeFileSync(join(root, "node_modules/cotal-ai/package.json"), JSON.stringify({ name: "cotal-ai", version: "1.0.0", bin: { cotal: "./dist/cotal.js" } }));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, { HOME: join(root, "person"), XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: join(root, "home") });
for (const name of ["person", "config"]) mkdirSync(join(root, name), { mode: 0o700 });
Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
const { pruneRetainedConnectorConfig, retainConnectorConfig } = await import("../src/connector-retention.js");
const { bootIdentity, holderStart } = await import("../src/connector-holder-identity.js");
const { acquireLock } = await import("../src/advisory-lock.js");
const sets = dirname(dirname(retainConnectorConfig()));

/** An older set as a release writes it, with this mode on its `seed` folder. */
function olderSet(version: string, mode: number): { path: string; seed: string } {
  const path = join(sets, version), seed = join(path, "cotal/seed");
  mkdirSync(seed, { recursive: true, mode: 0o700 });
  mkdirSync(join(path, "cotal/extensions"), { mode: 0o700 });
  mkdirSync(join(path, "holders"), { mode: 0o700 });
  writeFileSync(join(path, "holders-v1.json"), '{"v":1}\n', { mode: 0o600 });
  writeFileSync(join(path, "selection.json"), JSON.stringify({ v: 1, entry, version, root: join(path, "cotal") }), { mode: 0o600 });
  writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: version }), { mode: 0o600 });
  chmodSync(seed, mode);
  return { path, seed };
}
/** Cleans up as an update does, and gives each set's reason for staying. A set without one is gone. */
function cleanUp(): Map<string, string> {
  const lines: string[] = [], write = console.error;
  console.error = (...line) => { lines.push(line.join(" ")); };
  try { pruneRetainedConnectorConfig([], true); } finally { console.error = write; }
  return new Map(lines.flatMap(line => { const found = /^Connector set (\S+) kept: (.*)\.$/.exec(line); return found ? [[found[1]!, found[2]!] as const] : []; }));
}

let passed = 0, failed = 0, helper: ChildProcess | undefined;
function cell(name: string, body: () => void): void {
  try { body(); passed++; console.log(`ok - ${name}`); }
  catch (error) { failed++; console.log(`not ok - ${name}\n    ${error instanceof Error ? error.message : String(error)}`); }
}
try {
  const closed = olderSet("0.0.1", 0o700), readable = olderSet("0.0.2", 0o755);
  const shared = olderSet("0.0.3", 0o775), open = olderSet("0.0.4", 0o757), linked = olderSet("0.0.5", 0o755);
  const held = olderSet("0.0.6", 0o755), writing = olderSet("0.0.7", 0o755), unfinished = olderSet("0.0.8", 0o755);
  rmSync(linked.seed, { recursive: true });
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o755 });
  symlinkSync(elsewhere, linked.seed);
  writeFileSync(join(held.path, "holders/seat.json"), JSON.stringify({ v: 1, manager: "manager", agent: "worker", custody: { pid: process.pid, start: holderStart(process.pid), boot: bootIdentity() } }), { mode: 0o600 });
  writeFileSync(join(unfinished.seed, "reconcile.cursor.json"), "{}", { mode: 0o600 });
  const writer = acquireLock(join(writing.seed, "reconcile.lock"), { label: "a connector writer" });
  let kept: Map<string, string>;
  try { kept = cleanUp(); } finally { writer.release(); }

  const plain = kept.get("0.0.1");
  console.log(plain === undefined ? "here the cleanup can inspect every process, so a set that nothing uses goes" : `here a set that nothing uses stays: ${plain}`);
  console.log(`and one with a \`seed\` that others may read ${existsSync(readable.path) ? `stays: ${kept.get("0.0.2")}` : "goes"}`);
  cell("a private `seed` gives a set no reason of its own to stay", () => {
    assert.ok(plain === undefined || plain === UNINSPECTED || plain === UNAVAILABLE, plain);
    assert.equal(existsSync(closed.path), plain !== undefined);
  });
  cell("a `seed` that others may read gets the same answer", () => {
    assert.equal(kept.get("0.0.2"), plain);
    assert.equal(existsSync(readable.path), plain !== undefined);
  });
  for (const [version, { path, seed }] of [["0.0.3", shared], ["0.0.4", open]] as const) cell(`a \`seed\` that others may write to keeps its set, and the reason names it (${version})`, () => {
    assert.equal(kept.get(version), `others can write to ${seed}; \`chmod go-w ${seed}\` closes it for them`);
    assert.ok(existsSync(path));
  });
  cell("a link in the place of `seed` keeps its set", () => {
    assert.equal(kept.get("0.0.5"), "holder or connector state could not be read");
    assert.ok(existsSync(linked.path) && existsSync(elsewhere));
  });
  for (const [version, { path }, reason] of [
    ["0.0.6", held, "a seat holder is live or its exit cannot be verified"],
    ["0.0.7", writing, "a connector writer is active"],
    ["0.0.8", unfinished, "connector writes or recovery are unfinished"],
  ] as const) cell(`with a readable \`seed\`, a set still stays when ${reason}`, () => {
    assert.equal(kept.get(version), reason);
    assert.ok(existsSync(path));
  });
  cell("the cleanup changes no folder's permissions", () => {
    assert.deepEqual([shared, open, held, writing, unfinished].map(({ seed }) => statSync(seed).mode & 0o777), [0o775, 0o757, 0o755, 0o755, 0o755]);
  });

  // A program that hides itself from inspection, as an ssh-agent does, may use any set.
  if (plain === UNINSPECTED) cell("a process that can't be inspected keeps a set whose `seed` others may read", () => { assert.equal(kept.get("0.0.2"), UNINSPECTED); });
  else if (process.platform === "linux") {
    assert.equal(spawnSync("ssh-agent", ["-h"]).error, undefined, "this cell needs ssh-agent");
    helper = spawn("ssh-agent", ["-D", "-a", join(root, "agent")], { stdio: "ignore" });
    for (let wait = 0; !existsSync(join(root, "agent")) && wait < 100; wait++) await delay(50);
    const hidden = olderSet("0.0.9", 0o755), again = cleanUp();
    cell("a process that can't be inspected keeps a set whose `seed` others may read", () => {
      assert.equal(again.get("0.0.9"), UNINSPECTED);
      assert.ok(existsSync(hidden.path));
    });
  } else console.log("not checked here: a process that can't be inspected, since this system offers no process check");
} finally {
  helper?.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
